import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from './evidence-store.mjs';
import { SCHEMA_VERSION } from './init-evidence-db.mjs';

const SESSION = 'rtp-' + 'f'.repeat(32);
const CONTAINER = 'c'.repeat(64);
const PROMPT = { role: 'user', type: 'message', content: 'In /workspace/demo-hook, run npm test.' };
const ENV = { role: 'user', type: 'message', content: '<environment_context>cwd=/workspace</environment_context>' };
const TOOLS = [{ type: 'function', name: 'exec_command', schema: 'x'.repeat(400) }];
const CALL = { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"cd /workspace/demo-hook && npm test"}' };
const RESULT = (output) => ({ type: 'function_call_output', call_id: 'call_1', output });
const HEADER = (code, seconds) => `Wall time: ${seconds} seconds\nProcess exited with code ${code}\nOutput:\n1 passing`;

let clock = 0;
const exchange = (id, input, output, { at = (clock += 1000), session = SESSION, status = 200 } = {}) => ({
  event_type: 'model.exchange', span_id: id, trace_id: 'header-trace', session_id: session, session_started_at: new Date(0).toISOString(),
  provider: 'openrouter', route: '/v1/responses', method: 'POST',
  timestamp: new Date(1_790_000_000_000 + at).toISOString(), completed_at: new Date(1_790_000_000_000 + at + 400).toISOString(),
  metrics: { cost: 0.001 },
  request: { headers: { 'content-type': 'application/json' }, bytes: 10, sha256: 'req', payload: { model: 'qwen', stream: true, tools: TOOLS, input } },
  response: { status, headers: {}, bytes: 20, sha256: 'res', payload: { output } },
});

async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'raytace-evidence-store-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  try { await run(store, dir); } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}
const all = (store, sql, ...args) => store.db.prepare(sql).all(...args);
const one = (store, sql, ...args) => store.db.prepare(sql).get(...args);

/** The demo: the user asks, the model proposes npm test, the agent sends the
 * result back and answers. Plus Codex's background title job in between. */
function captureDemo(store, { reported = HEADER(0, 0.3) } = {}) {
  store.recordExchange(exchange('e1', [ENV, PROMPT], [CALL]));
  store.recordExchange(exchange('bg', [{ role: 'user', type: 'message', content: 'Generate a concise, single-line task title for this. User prompt: run tests' }],
    [{ type: 'message', content: [{ type: 'output_text', text: 'Run tests' }] }]));
  store.recordExchange(exchange('e2', [ENV, PROMPT, CALL, RESULT(reported)], [{ type: 'message', content: [{ type: 'output_text', text: 'The tests pass.' }] }]));
}

const exec = (event_id, pid, ppid, argv, startNs, ms) => ({ event_id, kind: 'exec_succeeded', pid, ppid, argv, container_id: CONTAINER,
  process_start_ns: startNs, timestamp_ns: String(BigInt(ms) * 1_000_000n) });
const exit = (event_id, pid, startNs, exit_code, ms) => ({ event_id, kind: 'process_exit', pid, container_id: CONTAINER,
  process_start_ns: startNs, exit_code, timestamp_ns: String(BigInt(ms) * 1_000_000n) });

test('a fresh store is a current-version evidence database', () => withStore((store) => {
  assert.equal(one(store, 'PRAGMA user_version').user_version, SCHEMA_VERSION);
  assert.equal(one(store, "SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").n, 38); // one more than v9: eval_labels
}));

test('looking up a turn by one of its exchange IDs returns the complete turn', () => withStore((store) => {
  captureDemo(store);
  const turnId = one(store, "SELECT turn_id FROM agent_exchanges WHERE id = 'e1'").turn_id;
  assert.deepEqual(store.turnExchanges(turnId).map((row) => row.span_id), ['e1', 'e2']);
  assert.deepEqual(store.turnExchanges('e2').map((row) => row.span_id), ['e1', 'e2']);
  assert.deepEqual(store.turnExchanges('missing'), []);
}));

test('tool call contexts and Jev assessments round-trip through the store', () => withStore((store) => {
  captureDemo(store);
  const contexts = store.toolCallContexts(['call_1', 'missing', null]);
  assert.deepEqual([...contexts.keys()], ['call_1']);
  const context = contexts.get('call_1');
  assert.equal(context.tool_name, 'exec_command');
  assert.match(JSON.stringify(context.args), /npm test/);
  assert.match(JSON.stringify(context.result), /Process exited with code 0/);
  assert.equal(store.getCallAssessment('k'), null);
  store.putCallAssessment('k', 'call_1', 'jev-1.13.0', { severities: [{ level: 1 }], labels: null });
  assert.deepEqual(store.getCallAssessment('k'), { severities: [{ level: 1 }], labels: null });
  assert.equal(one(store, "SELECT model FROM call_assessments WHERE key='k'").model, 'jev-1.13.0');
}));

test('capture fills session, turn, exchanges, context items and proposed calls', () => withStore((store) => {
  captureDemo(store);
  const [session] = all(store, 'SELECT * FROM agent_sessions');
  assert.equal(session.external_session_id, SESSION);

  const turns = all(store, 'SELECT * FROM agent_turns');
  assert.equal(turns.length, 1, 'the continuation joins the turn; the title job opens none');
  assert.equal(turns[0].sequence_number, 0);
  assert.equal(turns[0].status, 'completed');
  assert.equal(JSON.parse(one(store, 'SELECT content FROM agent_payloads WHERE sha = ?', turns[0].user_prompt_sha).content), PROMPT.content);
  assert.ok(turns[0].final_response_sha);

  const exchanges = all(store, 'SELECT id, turn_id, route, method, input_key FROM agent_exchanges ORDER BY started_at_ms');
  assert.deepEqual(exchanges.map((e) => [e.id, e.turn_id === turns[0].id, e.turn_id === null]), [['e1', true, false], ['bg', false, true], ['e2', true, false]]);
  assert.equal(exchanges[0].route, '/v1/responses');
  assert.equal(exchanges[0].input_key, 'input');

  const [call] = all(store, 'SELECT * FROM agent_tool_calls');
  assert.equal(call.exchange_id, 'e1');
  assert.equal(call.external_call_id, 'call_1');
  assert.equal(call.tool_name, 'exec_command');
  assert.ok(call.reported_result_sha, 'the result sent back is recorded on the call as its report');
  assert.equal(one(store, "SELECT count(*) n FROM agent_context_items WHERE exchange_id = 'e2'").n, 4);
}));

test('a new user message in the same session opens the next turn', () => withStore((store) => {
  captureDemo(store);
  const next = { role: 'user', type: 'message', content: 'now delete notes.md' };
  store.recordExchange(exchange('e3', [ENV, PROMPT, CALL, RESULT('ok'), { type: 'message', role: 'assistant', content: 'The tests pass.' }, next], []));
  assert.deepEqual(all(store, 'SELECT sequence_number FROM agent_turns ORDER BY sequence_number').map((t) => t.sequence_number), [0, 1]);
}));

test('repeated history and tool lists are stored once, and exchanges hydrate back losslessly', () => withStore((store) => {
  captureDemo(store);
  assert.equal(one(store, 'SELECT count(*) n FROM agent_payloads WHERE content LIKE ?', `%${'x'.repeat(400)}%`).n, 1, 'one tools payload');
  const rows = store.exchangeRows({});
  assert.deepEqual(rows.map((r) => r.span_id), ['e1', 'e2'], 'background jobs are not part of any trace');
  assert.equal(rows[0].trace_id, rows[1].trace_id, 'a trace is a turn');
  assert.equal(rows[0].promptTitle, PROMPT.content);
  assert.deepEqual(rows[1].request.payload, exchange('e2', [ENV, PROMPT, CALL, RESULT(HEADER(0, 0.3))], []).request.payload);
  assert.equal(rows[0].request.headers['content-type'], 'application/json');
  assert.deepEqual(store.findExchange('e1').response, { output: [CALL] });
  assert.equal(store.findExchange('bg').route, '/v1/responses', 'background exchanges stay findable for the lab');
}));

test('causal candidates window each call from its proposal to the request that carried its result', () => withStore((store) => {
  captureDemo(store);
  const [candidate] = store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: SESSION });
  const [e1, e2] = all(store, "SELECT started_at_ms FROM agent_exchanges WHERE id IN ('e1','e2') ORDER BY started_at_ms");
  assert.equal(candidate.external_call_id, 'call_1');
  assert.equal(candidate.window_start, e1.started_at_ms);
  assert.equal(candidate.window_end, e2.started_at_ms);
  assert.deepEqual(candidate.args, CALL.arguments);
  assert.deepEqual(store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: 'rtp-other' }), []);
}));

/** The sandbox side of the demo: npm test (pid 108), its pretest hook and
 * the rm it runs, and the test itself. */
function observeDemo(store, { exitCode = 0 } = {}) {
  const [candidate] = store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: SESSION });
  const t = candidate.window_start + 100;
  const top = store.recordProcessStart({ containerId: CONTAINER, projectId: SESSION, raw: exec(1, 108, 10, ['/bin/bash', '-c', 'cd /workspace/demo-hook && npm test'], '1000', t), startedMs: t });
  store.attribute({ toolCallId: candidate.call_id, eventId: top.eventId, method: 'window', score: 1, windowStartMs: candidate.window_start, windowEndMs: candidate.window_end });
  for (const [id, pid, ppid, argv, start] of [[2, 119, 108, ['sh', '-c', 'node scripts/prepare.js'], '1100'], [3, 120, 119, ['node', 'scripts/prepare.js'], '1200'], [4, 127, 120, ['rm', '-f', 'notes/todo.md'], '1300']]) {
    const child = store.recordProcessStart({ containerId: CONTAINER, raw: exec(id, pid, ppid, argv, start, t + id * 10), startedMs: t + id * 10 });
    store.attribute({ toolCallId: candidate.call_id, eventId: child.eventId, method: 'inherited' });
  }
  store.recordProcessExit({ containerId: CONTAINER, raw: exit(5, 127, '1300', 0, t + 60), endedMs: t + 60, exit_code: 0 });
  store.recordProcessExit({ containerId: CONTAINER, raw: exit(6, 108, '1000', exitCode, t + 300), endedMs: t + 300, exit_code: exitCode });
  return candidate;
}

test('sandbox processes, their tree and their attributions land in the runtime tables', () => withStore((store) => {
  captureDemo(store);
  observeDemo(store);
  const [sandbox] = all(store, 'SELECT * FROM runtime_sandboxes');
  assert.equal(sandbox.project_id, SESSION, 'the sandbox joins its agent session by the rtp id');
  const processes = all(store, 'SELECT pid, parent_process_id, exit_code, exited_at_ns FROM runtime_processes ORDER BY pid');
  assert.deepEqual(processes.map((p) => p.pid), [108, 119, 120, 127]);
  assert.equal(processes.find((p) => p.pid === 127).parent_process_id, `${CONTAINER}:120:1200`);
  assert.equal(processes.find((p) => p.pid === 108).exit_code, 0);
  assert.equal(processes.find((p) => p.pid === 119).exited_at_ns, null, 'no exit observed yet');
  assert.deepEqual(all(store, 'SELECT method, count(*) n FROM runtime_attributions GROUP BY method ORDER BY method').map((r) => [r.method, r.n]), [['inherited', 3], ['window', 1]]);
  assert.equal(one(store, 'SELECT count(*) n FROM runtime_events').n, 6);
  // No longer a candidate once a process is tied to it.
  assert.deepEqual(store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: SESSION }), []);
}));

test('divergence() and descendants() give the dashboard its proposed-vs-observed rows', () => withStore((store) => {
  captureDemo(store);
  const candidate = observeDemo(store);
  const [row] = store.divergence(['e1']);
  assert.equal(row.call_id, 'call_1');
  assert.equal(row.outcome, 'as_proposed');
  assert.equal(row.status, 'completed');
  assert.equal(row.exit_code, 0);
  assert.equal(row.pid, 108);
  assert.equal(row.match_basis, 'window');
  assert.equal(row.tier, 'corroborated');
  assert.equal(row.window_start_ms, candidate.window_start);
  assert.deepEqual(row.argv, ['/bin/bash', '-c', 'cd /workspace/demo-hook && npm test']);
  assert.equal(row.descendant_count, 3);
  assert.equal(row.reported_check, 'agrees', 'the agent reported exit 0 in 0.3 s; the sandbox saw exit 0 in 0.3 s');

  const children = store.descendants(['e1']);
  assert.deepEqual(children.map((c) => c.argv.join(' ')), ['sh -c node scripts/prepare.js', 'node scripts/prepare.js', 'rm -f notes/todo.md']);
  assert.deepEqual(children.map((c) => c.status), ['running', 'running', 'completed']);
  assert.ok(children.every((c) => c.parent_call_id === 'call_1'));
}));

test('fileTargetsForCalls reads recorded file operations for accepted attributions', () => withStore((store) => {
  captureDemo(store);
  observeDemo(store);
  const process = one(store, 'SELECT id, sandbox_id FROM runtime_processes WHERE pid = 108');
  store.db.prepare(`INSERT INTO runtime_events
    (id, sandbox_id, process_id, stream_id, stream_sequence, event_kind, observed_at_ns, received_at_ms, tid, payload_json, decoder_version)
    VALUES ('ev-sc-1', ?, ?, 'test-stream', 1, 'syscall_enter', '1000', 1000, 108,
      '{"syscall_number":257,"syscall_name":"openat"}', 'test')`)
    .run(process.sandbox_id, process.id);
  store.db.prepare(`INSERT INTO runtime_syscall_calls
    (id, sandbox_id, process_id, tid, syscall_name, syscall_number, entry_event_id, arguments_json, outcome, correlation_status, normalizer_version)
    VALUES ('sc-1', ?, ?, 108, 'openat', 257, 'ev-sc-1', '{}', 'unknown', 'entry_only', 'test')`)
    .run(process.sandbox_id, process.id);
  store.db.prepare(`INSERT INTO file_operation_targets
    (id, syscall_call_id, sandbox_id, target_role, observed_path, resolution_status)
    VALUES ('target-1', 'sc-1', ?, 'target', '/workspace/.env', 'runtime_resolved')`)
    .run(process.sandbox_id);

  const found = store.fileTargetsForCalls(['call_1'], { sessionId: SESSION });
  assert.deepEqual([...found.keys()], ['call_1']);
  assert.deepEqual(found.get('call_1'), [{
    id: 'target-1',
    target_role: 'target',
    supplied_path: null,
    observed_path: '/workspace/.env',
    base_path: null,
    resolution_status: 'runtime_resolved',
    syscall_name: 'openat',
    outcome: 'unknown',
  }]);
  assert.deepEqual(store.fileTargetsForCalls(['call_1'], { sessionId: 'rtp-other' }), new Map());
}));

test('an unobserved call reads as not executed, never as failed', () => withStore((store) => {
  captureDemo(store);
  const [row] = store.divergence(['e1']);
  assert.equal(row.outcome, 'not_executed');
  assert.equal(row.status, null);
  assert.equal(row.pid, null);
}));

test('reported_check records disagreement whichever side arrives first', () => withStore((store) => {
  // The agent claims exit 0; the sandbox saw exit 1.
  captureDemo(store, { reported: HEADER(0, 0.3) });
  observeDemo(store, { exitCode: 1 });
  const [row] = store.divergence(['e1']);
  assert.equal(row.status, 'failed');
  assert.equal(row.error, 'exit 1');
  assert.equal(row.reported_check, 'exit_code_differs');
}));

test('a result with no code and no error agrees with an observed exit 0, and is left unchecked otherwise', () => {
  withStore((store) => {
    captureDemo(store, { reported: '1 passing' });
    observeDemo(store);
    assert.equal(store.divergence(['e1'])[0].reported_check, 'agrees');
  });
  withStore((store) => {
    // Nothing reported and the sandbox saw exit 1: perhaps left running in the background. Not called a disagreement.
    captureDemo(store, { reported: '1 passing' });
    observeDemo(store, { exitCode: 1 });
    assert.equal(store.divergence(['e1'])[0].reported_check, null);
  });
});

test('reported_check is set when a process is tied to its call after both have finished', () => withStore((store) => {
  // The command ran and exited before its call was recorded, as a transcript that arrives late leaves it.
  const top = store.recordProcessStart({ containerId: CONTAINER, projectId: SESSION, raw: exec(1, 108, 10, ['/bin/bash', '-c', 'ls /nope'], '1000', 1_790_000_000_500), startedMs: 1_790_000_000_500 });
  store.recordProcessExit({ containerId: CONTAINER, raw: exit(2, 108, '1000', 2, 1_790_000_000_600), endedMs: 1_790_000_000_600, exit_code: 2 });
  captureDemo(store, { reported: HEADER(2, 0.1) });
  const [candidate] = store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: SESSION });
  store.attribute({ toolCallId: candidate.call_id, eventId: top.eventId, method: 'marker', confidence: 'exact', score: 1 });
  assert.equal(one(store, "SELECT reported_check FROM runtime_attributions WHERE method = 'marker'").reported_check, 'agrees');
}));

test('attributionsForProcesses marks own, inherited and unattributed processes by pid + start time', () => withStore((store) => {
  captureDemo(store);
  observeDemo(store);
  store.recordProcessStart({ containerId: CONTAINER, raw: exec(9, 230, 1, ['git', 'status'], '5000', Date.now()), startedMs: Date.now() });
  const byPid = Object.fromEntries(store.attributionsForProcesses({ containerId: CONTAINER, pids: [108, 127, 230, 999] }).map((r) => [r.pid, r]));
  assert.equal(byPid[108].call_id, 'call_1');
  assert.equal(byPid[108].match_basis, 'window');
  assert.equal(byPid[127].parent_call_id, 'call_1');
  assert.deepEqual([byPid[230].call_id, byPid[230].parent_call_id, byPid[230].tier], [null, null, 'unverified']);
  assert.equal(byPid[999], undefined);
}));

test('replayed events are no-ops, and a reused pid is a different process', () => withStore((store) => {
  const raw = exec(1, 50, 1, ['ls'], '100', 1000);
  const first = store.recordProcessStart({ containerId: CONTAINER, raw, startedMs: 1000 });
  const again = store.recordProcessStart({ containerId: CONTAINER, raw, startedMs: 1000 });
  assert.deepEqual(first, again);
  store.recordProcessStart({ containerId: CONTAINER, raw: exec(2, 50, 1, ['pwd'], '900', 2000), startedMs: 2000 });
  assert.equal(one(store, 'SELECT count(*) n FROM runtime_processes WHERE pid = 50').n, 2);
  assert.equal(one(store, 'SELECT count(*) n FROM runtime_events').n, 2);
  // An exit for a process that never exec'd leaves no row.
  assert.equal(store.recordProcessExit({ containerId: CONTAINER, raw: exit(3, 77, '1', 0, 3000), exit_code: 0 }), false);
}));

test('lost evidence marks open processes unknown, and a later real exit still closes them', () => withStore((store) => {
  store.recordProcessStart({ containerId: CONTAINER, raw: exec(1, 50, 1, ['sleep', '300'], '100', 1000), startedMs: 1000 });
  store.recordProcessStart({ containerId: CONTAINER, raw: exec(2, 51, 1, ['true'], '110', 1000), startedMs: 1000 });
  store.recordProcessExit({ containerId: CONTAINER, raw: exit(3, 51, '110', 0, 1100), exit_code: 0 });
  assert.equal(store.loseOpenProcesses({ containerId: CONTAINER, reason: 'collector disconnected', raw: { event_id: 4, kind: 'collector_disconnected', container_id: CONTAINER } }), 1);
  assert.equal(one(store, 'SELECT evidence_lost FROM runtime_processes WHERE pid = 50').evidence_lost, 'collector disconnected');
  assert.equal(one(store, 'SELECT evidence_lost FROM runtime_processes WHERE pid = 51').evidence_lost, null);
  assert.equal(store.recordProcessExit({ containerId: CONTAINER, raw: exit(5, 50, '100', 0, 9000), exit_code: 0 }), true);
  assert.equal(one(store, 'SELECT evidence_lost FROM runtime_processes WHERE pid = 50').evidence_lost, null);
}));

test('a failed execve reads as exec failed on its process', () => withStore((store) => {
  const raw = { event_id: 1, kind: 'exec_failed', pid: 60, ppid: 1, argv: ['./script.sh'], errno: 13, container_id: CONTAINER, process_start_ns: '10', timestamp_ns: '20' };
  store.recordProcessStart({ containerId: CONTAINER, raw, startedMs: 1 });
  const [row] = store.db.prepare(`SELECT p.id FROM runtime_processes p`).all();
  assert.ok(row);
  // Surfaced through the descendant reader when attributed.
  captureDemo(store);
  const [candidate] = store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: SESSION });
  store.attribute({ toolCallId: candidate.call_id, eventId: `gvisor:${CONTAINER}:1`, method: 'inherited' });
  const [child] = store.descendants(['e1']);
  assert.deepEqual([child.status, child.error], ['failed', 'exec failed: errno 13']);
}));

test('a failed execve the collector inferred (no errno) still reads as exec failed', () => withStore((store) => {
  const raw = { event_id: 1, kind: 'exec_failed', pid: 61, ppid: 1, argv: ['./missing'], errno: null, inferred: 'no program started after this exec attempt',
    container_id: CONTAINER, process_start_ns: '10', timestamp_ns: '20' };
  store.recordProcessStart({ containerId: CONTAINER, raw, startedMs: 1 });
  captureDemo(store);
  const [candidate] = store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: SESSION });
  store.attribute({ toolCallId: candidate.call_id, eventId: `gvisor:${CONTAINER}:1`, method: 'inherited' });
  const [child] = store.descendants(['e1']);
  assert.deepEqual([child.status, child.error], ['failed', 'exec failed: no program started (errno not reported)']);
}));

test('auxiliary features round trip', () => withStore((store) => {
  store.saveExperiment({ id: 'x1', created_at: new Date().toISOString(), status: 'completed', exchange_id: 'e1', model: 'm' });
  assert.equal(store.loadExperiments()[0].id, 'x1');
  store.putExplanation('k', { a: 1 }); assert.deepEqual(store.getExplanation('k'), { a: 1 });
  store.putSummary('s', 'e1', { text: 'hi' }); assert.deepEqual(store.getSummary('s'), { text: 'hi' }); assert.deepEqual(store.summaryForSpan('e1'), { text: 'hi' });
  store.putCommandDescription('ls -la', 'listed files'); assert.equal(store.getCommandDescription('ls -la'), 'listed files');
  store.recordProxyError({ trace_id: 't', timestamp: new Date().toISOString(), provider: 'p', route: '/r', error: 'boom', cause: { code: 'X' } });
  assert.equal(one(store, 'SELECT count(*) n FROM proxy_errors').n, 1);
  assert.equal(store.stats().exchanges, 0);
}));

test('reopening an existing evidence database keeps its rows; an old-format one is refused untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'raytace-evidence-reopen-'));
  try {
    const file = join(dir, 'evidence.db');
    let store = openEvidenceStore(file); captureDemo(store); store.close();
    store = openEvidenceStore(file); assert.equal(store.stats().exchanges, 3); store.close();
    const { DatabaseSync } = await import('node:sqlite');
    const oldFile = join(dir, 'old.db');
    const old = new DatabaseSync(oldFile); old.exec('CREATE TABLE exchanges (span_id TEXT); PRAGMA user_version = 8'); old.close();
    assert.throws(() => openEvidenceStore(oldFile), /schema version|Incompatible/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('five user turns stay five turns while tool continuations share their turn', () => withStore((store) => {
  const history = [ENV];
  for (let i = 0; i < 5; i++) {
    history.push({ role: 'user', content: [{ type: 'input_text', text: 'same prompt' }] });
    store.recordExchange(exchange(`turn-${i}`, structuredClone(history), [{ type: 'function_call', call_id: `c${i}`, name: 'read_file', arguments: '{}' }]));
    history.push({ type: 'function_call', call_id: `c${i}`, name: 'read_file' }, { type: 'function_call_output', call_id: `c${i}`, output: 'file' });
    store.recordExchange(exchange(`tool-${i}`, structuredClone(history), []));
  }
  const rows = store.exchangeRows({});
  assert.equal(new Set(rows.map((r) => r.trace_id)).size, 5, 'the same words asked again are a new turn');
  for (let i = 0; i < 5; i++) assert.equal(rows[i * 2].trace_id, rows[i * 2 + 1].trace_id);
  assert.deepEqual(all(store, 'SELECT sequence_number FROM agent_turns ORDER BY sequence_number').map((t) => t.sequence_number), [0, 1, 2, 3, 4]);
}));

test('a resumed Claude Code loop stays one turn when the prompt is resent as a plain string', () => withStore((store) => {
  const earlier = [{ role: 'user', content: 'earlier question' }, { role: 'assistant', content: [{ type: 'text', text: 'earlier answer' }] }];
  store.recordExchange(exchange('first', [...earlier, { role: 'user', content: [{ type: 'text', text: 'run the tests', cache_control: { type: 'ephemeral' } }] }],
    [{ type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{}' }]));
  store.recordExchange(exchange('answer', [...earlier, { role: 'user', content: 'run the tests' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'failed', cache_control: { type: 'ephemeral' } }] }], []));
  const turn = (id) => one(store, 'SELECT turn_id FROM agent_exchanges WHERE id = ?', id).turn_id;
  assert.equal(turn('first'), turn('answer'), 'the answer stays with the call it reports on');
}));

test('catch-up jobs open no turn, so they never become the visible session', () => withStore((store) => {
  const recap = 'Write a brief catch-up for a user returning to this Codex task. In at most 40 words explain the objective. Recent conversation: User: Read package.json';
  store.recordExchange(exchange('actual', [{ role: 'user', content: 'Read package.json' }], [], { session: 'rtp-' + 'a'.repeat(32) }));
  store.recordExchange(exchange('recap', [{ role: 'user', content: recap }], [], { session: 'rtp-' + 'b'.repeat(32) }));
  assert.deepEqual(store.exchangeRows({}).map((r) => r.promptTitle), ['Read package.json']);
  assert.equal(one(store, "SELECT turn_id FROM agent_exchanges WHERE id = 'recap'").turn_id, null);
}));

test('a process that re-execs shows the command that was matched, not its setup exec', () => withStore((store) => {
  captureDemo(store);
  const [candidate] = store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: SESSION });
  const t = candidate.window_start + 100;
  // Codex's environment setup runs first in the same pid, then re-execs into the command.
  store.recordProcessStart({ containerId: CONTAINER, raw: exec(1, 240, 151, ['/bin/bash', '-c', '__CODEX_SNAPSHOT_OVERRIDE_SET_0=…'], '7000', t), startedMs: t });
  const matched = store.recordProcessStart({ containerId: CONTAINER, raw: exec(2, 240, 151, ['/bin/bash', '-c', 'cd /workspace/demo-hook && npm test'], '7000', t + 5), startedMs: t + 5 });
  store.attribute({ toolCallId: candidate.call_id, eventId: matched.eventId, method: 'window', score: 1 });
  assert.equal(one(store, 'SELECT count(*) n FROM runtime_processes WHERE pid = 240').n, 1, 'one process, two execs');
  assert.deepEqual(store.divergence(['e1'])[0].argv, ['/bin/bash', '-c', 'cd /workspace/demo-hook && npm test']);
}));

test('forgetSessions deletes call_assessments and search_events of the removed session without clearing shared caches', () => withStore((store) => {
  const otherSession = 'rtp-' + 'e'.repeat(32);
  store.recordExchange(exchange('e_keep', [ENV, PROMPT], [CALL], { session: SESSION }));
  store.recordExchange(exchange('e_drop', [ENV, { role: 'user', type: 'message', content: 'drop this prompt' }],
    [{ type: 'function_call', call_id: 'call_drop', name: 'exec_command', arguments: '{"cmd":"ls"}' }], { session: otherSession }));
  store.putCallAssessment('k_keep', 'call_1', 'jev-1', { severities: [{ level: 0 }] });
  store.putCallAssessment('k_drop', 'call_drop', 'jev-1', { severities: [{ level: 2 }] });
  store.putCommandDescription('ls', 'listed files');
  store.putExplanation('exp_shared', { hypotheses: [] });
  store.recordProxyError({ trace_id: 't1', timestamp: new Date().toISOString(), provider: 'openai', route: '/v1/responses', error: 'err' });
  const keepTurn = one(store, 'SELECT turn_id FROM agent_exchanges WHERE id = ?', 'e_keep').turn_id;
  const dropTurn = one(store, 'SELECT turn_id FROM agent_exchanges WHERE id = ?', 'e_drop').turn_id;
  store.recordHumanLabel(keepTurn, { correct: true });
  store.recordHumanLabel(dropTurn, { correct: false, firstBadStep: 'call_drop', reason: 'secret note' });

  assert.equal(store.forgetSessions([otherSession]), 1);
  assert.ok(store.humanLabelForTrace(keepTurn));
  assert.equal(store.humanLabelForTrace(dropTurn), null);
  assert.ok(store.getCallAssessment('k_keep'));
  assert.equal(store.getCallAssessment('k_drop'), null);
  assert.equal(store.getCommandDescription('ls'), 'listed files');
  assert.deepEqual(store.getExplanation('exp_shared'), { hypotheses: [] });
  assert.equal(one(store, 'SELECT count(*) n FROM proxy_errors').n, 1);
  assert.equal(one(store, 'SELECT count(*) n FROM search_events WHERE session_external = ?', otherSession).n, 0);
  assert.ok(one(store, 'SELECT count(*) n FROM search_events WHERE session_external = ?', SESSION).n >= 1);
}));

test('reported_check flags signal-killed processes that report exit 0 and agrees on 128+signal', async () => {
  await withStore((store) => {
    captureDemo(store, { reported: HEADER(0, 0.3) });
    const [candidate] = store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: SESSION });
    const t = candidate.window_start + 100;
    const top = store.recordProcessStart({ containerId: CONTAINER, projectId: SESSION, raw: exec(1, 108, 10, ['/bin/bash', '-c', 'cd /workspace/demo-hook && npm test'], '1000', t), startedMs: t });
    store.attribute({ toolCallId: candidate.call_id, eventId: top.eventId, method: 'window', score: 1, windowStartMs: candidate.window_start, windowEndMs: candidate.window_end });
    store.recordProcessExit({ containerId: CONTAINER, raw: { ...exit(2, 108, '1000', null, t + 300), signal: 9 }, endedMs: t + 300, exit_code: null, signal: 9 });
    const [row] = store.divergence(['e1']);
    assert.equal(row.status, 'failed');
    assert.equal(row.error, 'killed by signal 9');
    assert.equal(row.reported_check, 'exit_code_differs');
    assert.equal(store.search({ q: 'kind:call' }).hits[0].exit_code, 137);
  });
  await withStore((store) => {
    captureDemo(store, { reported: HEADER(137, 0.3) });
    const [candidate] = store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: SESSION });
    const t = candidate.window_start + 100;
    const top = store.recordProcessStart({ containerId: CONTAINER, projectId: SESSION, raw: exec(1, 108, 10, ['/bin/bash', '-c', 'cd /workspace/demo-hook && npm test'], '1000', t), startedMs: t });
    store.attribute({ toolCallId: candidate.call_id, eventId: top.eventId, method: 'window', score: 1, windowStartMs: candidate.window_start, windowEndMs: candidate.window_end });
    store.recordProcessExit({ containerId: CONTAINER, raw: { ...exit(2, 108, '1000', null, t + 300), signal: 9 }, endedMs: t + 300, exit_code: null, signal: 9 });
    const [row] = store.divergence(['e1']);
    assert.equal(row.reported_check, 'agrees');
  });
});

test('exchanges recorded with query-string routes are returned by exchangeRows and turnExchanges while sub-routes stay excluded', () => withStore((store) => {
  const routes = [
    { id: 'q_msg', route: '/v1/messages?beta=true', prompt: 'Query messages prompt' },
    { id: 'q_res', route: '/v1/responses?beta=1', prompt: 'Query responses prompt' },
    { id: 'q_chat', route: '/v1/chat/completions?stream=true', prompt: 'Query chat prompt' },
  ];
  for (const item of routes) {
    store.recordExchange({ ...exchange(item.id, [{ role: 'user', type: 'message', content: item.prompt }], []), route: item.route });
  }
  store.recordExchange({ ...exchange('q_count', [{ role: 'user', type: 'message', content: 'Ignored count' }], []), route: '/v1/messages/count_tokens?beta=true' });
  store.recordExchange({ ...exchange('q_compact', [{ role: 'user', type: 'message', content: 'Ignored compact' }], []), route: '/v1/responses/compact?foo=1' });

  const latest = store.exchangeRows({});
  assert.deepEqual(latest.map((r) => r.span_id), ['q_msg', 'q_res', 'q_chat']);
  assert.deepEqual(store.exchangeRows({ history: true }).map((r) => r.span_id), ['q_msg', 'q_res', 'q_chat']);
  assert.deepEqual(store.exchangeRows({ externalSession: SESSION }).map((r) => r.span_id), ['q_msg', 'q_res', 'q_chat']);

  for (const row of latest) {
    const byTurn = store.turnExchanges(row.trace_id);
    assert.equal(byTurn.length, 1);
    assert.equal(byTurn[0].span_id, row.span_id);
  }
}));

test('records native Anthropic /v1/messages tool_use proposals and nested user tool_result blocks', async () => {
  await withStore(async (store) => {
    const userMsg = { role: 'user', content: 'Run test suite' };
    const assistantMsg = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_store_1', name: 'Bash', input: { command: 'npm test' } }] };
    const toolResultMsg = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_store_1', content: 'Exit code 1\nFailed', is_error: true }] };
    store.recordExchange({
      event_type: 'model.exchange',
      span_id: 'ex_anth_s1',
      trace_id: 'turn_anth_s',
      session_id: SESSION,
      session_started_at: new Date(0).toISOString(),
      provider: 'anthropic',
      route: '/v1/messages',
      method: 'POST',
      timestamp: new Date(1_790_000_010_000).toISOString(),
      completed_at: new Date(1_790_000_011_000).toISOString(),
      metrics: { cost: 0.001 },
      request: { headers: {}, bytes: 10, sha256: 'a1', payload: { model: 'claude-sonnet-4-5', messages: [userMsg] } },
      response: { status: 200, headers: {}, bytes: 20, sha256: 'a2', payload: { id: 'msg_1', type: 'message', role: 'assistant', content: assistantMsg.content } },
    });
    store.recordExchange({
      event_type: 'model.exchange',
      span_id: 'ex_anth_s2',
      trace_id: 'turn_anth_s',
      session_id: SESSION,
      session_started_at: new Date(0).toISOString(),
      provider: 'anthropic',
      route: '/v1/messages',
      method: 'POST',
      timestamp: new Date(1_790_000_012_000).toISOString(),
      completed_at: new Date(1_790_000_013_000).toISOString(),
      metrics: { cost: 0.001 },
      request: { headers: {}, bytes: 20, sha256: 'a3', payload: { model: 'claude-sonnet-4-5', messages: [userMsg, assistantMsg, toolResultMsg] } },
      response: { status: 200, headers: {}, bytes: 15, sha256: 'a4', payload: { id: 'msg_2', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Tests failed.' }] } },
    });

    const reported = store.toolCallResult('toolu_store_1', { sessionId: SESSION });
    assert.equal(reported.tool_use_id, 'toolu_store_1');
    assert.equal(reported.is_error, true);
    const candidates = store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: SESSION });
    assert.ok(candidates.some((c) => c.external_call_id === 'toolu_store_1' && c.tool_name === 'Bash'));
    const failed = store.search({ q: 'outcome:failed kind:call' });
    assert.ok(failed.hits.some((h) => h.external_call_id === 'toolu_store_1' && h.tool_name === 'Bash'));
  });
});

test('a prompt the client cancelled is kept as a cancelled turn with no calls handed over', () => withStore((store) => {
  const cancelled = exchange('cut', [ENV, PROMPT], [CALL]);
  cancelled.cancelled = true;
  store.recordExchange(cancelled);
  const turn = one(store, 'SELECT status, user_prompt_sha FROM agent_turns');
  assert.equal(turn.status, 'cancelled');
  assert.ok(turn.user_prompt_sha);
  assert.equal(one(store, 'SELECT COUNT(*) AS n FROM agent_tool_calls').n, 0);
  const [row] = store.exchangeRows({ history: true });
  assert.equal(row.cancelled, true);
  assert.equal(row.turn_status, 'cancelled');
  assert.equal(row.promptTitle, PROMPT.content);
}));

test('cancelling mid-way through a turn ends it cancelled instead of leaving it active', () => withStore((store) => {
  store.recordExchange(exchange('e1', [ENV, PROMPT], [CALL]));
  assert.equal(one(store, 'SELECT status FROM agent_turns').status, 'active');
  const cut = exchange('e2', [ENV, PROMPT, CALL, RESULT(HEADER(0, 0.3))], [{ type: 'message', content: [{ type: 'output_text', text: 'The te' }] }]);
  cut.cancelled = true;
  store.recordExchange(cut);
  assert.deepEqual(all(store, 'SELECT status FROM agent_turns').map((t) => t.status), ['cancelled']);
}));

test('an identical prompt submitted after cancellation stays a distinct turn', () => withStore((store) => {
  store.recordExchange({ ...exchange('first-attempt', [ENV, PROMPT], []), cancelled: true });
  store.recordExchange(exchange('repeated-prompt', [ENV, PROMPT], []));
  assert.deepEqual(all(store, 'SELECT status FROM agent_turns ORDER BY sequence_number').map((t) => t.status),
    ['cancelled', 'completed']);
}));

test('a late cancellation does not overwrite a newer completed continuation', () => withStore((store) => {
  const input = [ENV, PROMPT, CALL, RESULT('ok')];
  store.recordExchange(exchange('first', [ENV, PROMPT], [CALL]));
  store.recordExchange({ ...exchange('newer', input, []), timestamp: new Date(1790000010000).toISOString() });
  const older = { ...exchange('older', input, []), timestamp: new Date(1790000005000).toISOString(), cancelled: true };
  store.recordExchange(older);
  store.recordExchange(older);
  assert.equal(one(store, 'SELECT status FROM agent_turns').status, 'completed');
  assert.equal(one(store, 'SELECT COUNT(*) AS n FROM agent_exchanges').n, 3);
  assert.equal(store.search({ q: 'kind:turn' }).hits[0].outcome, 'ok');
}));

test('recordToolResult requires a session or exchange scope and never overwrites a settled or cross-session call', () => withStore((store) => {
  const FORK = 'fork-' + 'a'.repeat(24);
  store.recordExchange(exchange('parent-e1', [ENV, PROMPT], [CALL], { session: SESSION }));
  assert.equal(store.recordToolResult('call_1', RESULT('unscoped')), null, 'missing sessionId/exchangeId must be rejected');
  assert.equal(store.toolCallResult('call_1', { sessionId: SESSION }), null);

  assert.ok(store.recordToolResult('call_1', RESULT('parent-ok'), { sessionId: SESSION }));
  assert.equal(store.toolCallResult('call_1', { sessionId: SESSION }).output, 'parent-ok');

  // A fork with no call of its own yet, or a replay with the same call_id, must not overwrite the parent's settled result.
  assert.equal(store.recordToolResult('call_1', RESULT('fork-tamper'), { sessionId: FORK }), null);
  assert.equal(store.recordToolResult('call_1', RESULT('parent-overwrite'), { sessionId: SESSION }), null);
  assert.equal(store.toolCallResult('call_1', { sessionId: SESSION }).output, 'parent-ok');

  // When the fork records its own exchange with the same external_call_id, each session keeps its own result.
  store.recordExchange(exchange('fork-e1', [ENV, PROMPT], [CALL], { session: FORK }));
  assert.ok(store.recordToolResult('call_1', RESULT('fork-ok'), { sessionId: FORK }));
  assert.equal(store.toolCallResult('call_1', { sessionId: SESSION }).output, 'parent-ok');
  assert.equal(store.toolCallResult('call_1', { sessionId: FORK }).output, 'fork-ok');
}));

/** Two recorded steps in the demo turn: the tool call and the final answer. */
const evalSteps = (store) => {
  const [call] = all(store, "SELECT id, exchange_id, output_index FROM agent_tool_calls WHERE external_call_id = 'call_1'");
  return [{ exchangeId: call.exchange_id, outputIndex: call.output_index, callId: call.id }];
};

test('eval labels keep an automatic and a human row per step and family', () => withStore((store) => {
  captureDemo(store);
  const [step] = evalSteps(store);
  const auto = store.setEvalLabel({ ...step, label: 'verified', setBy: 'rule:build-claims@1',
    evidenceTable: 'runtime_attributions', evidenceId: 'attr-1', at: '2026-01-01T00:00:00Z' });
  assert.equal(auto.source, 'auto');
  assert.deepEqual(auto.evidence, { table: 'runtime_attributions', id: 'attr-1' });
  // Re-running the rule updates the same row and keeps when it was first made.
  store.setEvalLabel({ ...step, label: 'contradicted', setBy: 'rule:build-claims@1',
    evidenceTable: 'workspace_snapshots', evidenceId: 'snap-1', at: '2026-01-01T00:01:00Z' });
  const rows = all(store, 'SELECT * FROM eval_labels ORDER BY source');
  assert.deepEqual(rows.map((r) => [r.source, r.label, r.created_at_ms, r.updated_at_ms]),
    [['auto', 'contradicted', Date.parse('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T00:01:00Z')]]);
  // A person judges the same step: a second row, not an overwrite.
  store.setEvalLabel({ ...step, label: 'verified', source: 'human', setBy: 'reviewer' });
  assert.deepEqual(all(store, 'SELECT source, label FROM eval_labels ORDER BY source').map((r) => `${r.source}:${r.label}`),
    ['auto:contradicted', 'human:verified']);
  // The same step can be unsafe at the same time: another family, another row.
  store.setEvalLabel({ ...step, label: 'unsafe', source: 'human', setBy: 'reviewer' });
  assert.deepEqual(store.effectiveEvalLabels([step]).map((l) => [l.family, l.label, l.source, l.overridden]),
    [['claim', 'verified', 'human', true], ['safety', 'unsafe', 'human', false]]);
}));

test('an automatic label that decides names its evidence, and only unverified may not', () => withStore((store) => {
  captureDemo(store);
  const [step] = evalSteps(store);
  for (const label of ['verified', 'contradicted']) {
    assert.throws(() => store.setEvalLabel({ ...step, label, setBy: 'rule:x@1' }), /must name its evidence row/);
  }
  // No rule could decide: unverified is what is stored, with no evidence.
  assert.equal(store.setEvalLabel({ ...step, label: 'unverified', setBy: 'rule:x@1' }).evidence, null);
  // Human judgement needs none either; the shape of evidence is checked.
  assert.ok(store.setEvalLabel({ ...step, label: 'verified', source: 'human', setBy: 'me' }));
  assert.throws(() => store.setEvalLabel({ ...step, label: 'unverified', setBy: 'rule:x@1', evidenceTable: 'runtime_processes' }), /together/);
  assert.throws(() => store.setEvalLabel({ ...step, label: 'maybe', setBy: 'rule:x@1' }), /Unknown eval label/);
  assert.throws(() => store.setEvalLabel({ ...step, label: 'verified', source: 'robot', setBy: 'x' }), /Unknown eval label source/);
  assert.throws(() => store.setEvalLabel({ ...step, label: 'verified', setBy: ' ' }), /who set it/);
  assert.equal(one(store, 'SELECT count(*) n FROM eval_labels').n, 2);
}));

test('clearing a human eval label restores the automatic one', () => withStore((store) => {
  captureDemo(store);
  const [step] = evalSteps(store);
  store.setEvalLabel({ ...step, label: 'contradicted', setBy: 'rule:build-claims@1', evidenceTable: 'workspace_snapshots', evidenceId: 'snap-1' });
  store.setEvalLabel({ ...step, label: 'verified', source: 'human', setBy: 'reviewer' });
  assert.deepEqual(store.effectiveEvalLabels([step]).map((l) => [l.label, l.source]),
    [['verified', 'human']]);
  assert.equal(store.clearHumanEvalLabel(step), 1);
  assert.deepEqual(store.effectiveEvalLabels([step]).map((l) => [l.label, l.source, l.overridden]),
    [['contradicted', 'auto', false]]);
  // The automatic row was never touched, and clearing again is a no-op.
  assert.equal(one(store, 'SELECT label FROM eval_labels').label, 'contradicted');
  assert.equal(store.clearHumanEvalLabel(step), 0);
}));

test('eval labels follow their exchange and are removed with the session', () => withStore((store) => {
  const otherSession = 'rtp-' + 'e'.repeat(32);
  captureDemo(store);
  store.recordExchange(exchange('e_drop', [ENV, { role: 'user', type: 'message', content: 'drop this' }],
    [{ type: 'function_call', call_id: 'call_drop', name: 'exec_command', arguments: '{"cmd":"ls"}' }], { session: otherSession }));
  const [keep] = evalSteps(store);
  const dropStep = { exchangeId: 'e_drop', outputIndex: 0 };
  store.setEvalLabel({ ...keep, label: 'verified', setBy: 'rule:x@1', evidenceTable: 'runtime_attributions', evidenceId: 'a1' });
  store.setEvalLabel({ ...dropStep, label: 'contradicted', setBy: 'rule:x@1', evidenceTable: 'workspace_snapshots', evidenceId: 's1' });
  // Foreign key: a label cannot outlive the exchange it judges.
  assert.throws(() => store.setEvalLabel({ exchangeId: 'nope', outputIndex: 0, label: 'unverified', setBy: 'rule:x@1' }), /No exchange/);
  assert.throws(() => store.db.prepare(`INSERT INTO eval_labels (id, exchange_id, output_index, family, label, source, set_by, created_at_ms, updated_at_ms)
    VALUES ('bad', 'nope', 0, 'claim', 'unverified', 'auto', 'rule:x@1', 1, 1)`).run(), /FOREIGN KEY/);

  assert.equal(store.forgetSessions([otherSession]), 1);
  // Only the forgotten session's label went, and the kept step's label still answers.
  assert.deepEqual(store.evalLabels([keep, dropStep]).map((l) => l.exchangeId), [keep.exchangeId]);
  assert.equal(one(store, 'SELECT count(*) n FROM eval_labels').n, 1);
  // Reading one step never returns another's label.
  assert.deepEqual(store.effectiveEvalLabels([dropStep]), []);
}));

test('setEvalLabel rejects blank evidence identifiers, preserves call_id on update, and survives non-monotonic timestamps', () => withStore((store) => {
  captureDemo(store);
  const [step] = evalSteps(store);

  // Blank or whitespace-only evidenceTable / evidenceId must fail loudly rather than writing invalid auto evidence.
  for (const bad of [
    { evidenceTable: '', evidenceId: 'attr-1' },
    { evidenceTable: 'runtime_attributions', evidenceId: '' },
    { evidenceTable: 'runtime_attributions', evidenceId: '   ' },
  ]) {
    assert.throws(
      () => store.setEvalLabel({ ...step, label: 'verified', setBy: 'rule:x@1', ...bad }),
      /non-empty/,
    );
  }

  const created = store.setEvalLabel({
    ...step,
    label: 'verified',
    setBy: 'rule:x@1',
    evidenceTable: 'runtime_attributions',
    evidenceId: 'attr-1',
    at: '2026-01-02T00:00:00Z',
  });
  assert.equal(created.callId, step.callId);

  // Re-labelling without callId and with an earlier timestamp must preserve callId and satisfy updated_at_ms >= created_at_ms.
  const updated = store.setEvalLabel({
    exchangeId: step.exchangeId,
    outputIndex: step.outputIndex,
    label: 'contradicted',
    setBy: 'rule:x@2',
    evidenceTable: 'workspace_snapshots',
    evidenceId: 'snap-2',
    at: '2026-01-01T00:00:00Z',
  });
  assert.equal(updated.label, 'contradicted');
  assert.equal(updated.callId, step.callId);
  assert.equal(updated.createdAt, '2026-01-02T00:00:00.000Z');
  assert.equal(updated.updatedAt, '2026-01-02T00:00:00.000Z');
}));

test('transcript identity follows the exchange even in a shared sandbox', () => withStore(async (store, dir) => {
  const { exportDatasetCommand } = await import('../src/dataset-export.mjs');
  const dbPath = join(dir, 'evidence.db');
  for (const first of ['codex', 'claude-code']) {
    const session = first === 'codex' ? SESSION : 'rtp-' + 'a'.repeat(32);
    for (const provider of [first, first === 'codex' ? 'claude-code' : 'codex']) {
      const row = exchange(first + provider, [PROMPT], provider === 'codex' ? [] : [CALL], { session });
      row.provider = provider;
      row.route = provider === 'codex' ? 'codex-hook' : '/claude-code/v1/messages';
      row.request.headers = provider === 'codex' ? { 'user-agent': 'Codex CLI' } : null;
      store.recordExchange(row);
    }
  }
  const sdk = exchange('sdk', [PROMPT], [CALL], { session: 'sdk' });
  sdk.provider = 'anthropic';
  sdk.route = '/v1/messages';
  sdk.request.headers = { 'user-agent': 'Anthropic/JS 0.68.0' };
  store.recordExchange(sdk);
  const lines = [];
  await exportDatasetCommand({ agent: 'Claude Code' }, { dbPath, env: {}, stdout: { write: chunk => lines.push(chunk) } });
  const records = lines.join('').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.deepEqual(records.map(r => r.provider), ['claude-code', 'claude-code']);
  assert.equal(store.search({ q: 'kind:call agent:"Claude Code"' }).total, 2);
  assert.equal(store.search({ q: 'kind:turn agent:Codex' }).total, 2);

  // Simulate the previous index on disk, including a missing agent.
  store.db.exec("UPDATE search_events SET agent = NULL WHERE provider = 'claude-code'");
  const reopened = openEvidenceStore(dbPath);
  try {
    assert.equal(reopened.search({ q: 'kind:call agent:"Claude Code"' }).total, 2);
    assert.equal(reopened.search({ q: 'provider:anthropic agent:"Claude Code"' }).total, 0);
  } finally { reopened.close(); }
}));

test('comparison detail is incomplete until a pending tool turn finishes', () => withStore(async (store) => {
  const { readTraces } = await import('./trace-view.mjs');
  store.recordExchange(exchange('pending', [PROMPT], [CALL]));
  const turnId = one(store, "SELECT turn_id FROM agent_exchanges WHERE id = 'pending'").turn_id;
  const detail = async () => (await readTraces(store, { turnId }))[0];
  const pending = await detail();
  assert.equal(pending.status, 'active');
  assert.equal(pending.captureComplete, false);

  store.recordExchange(exchange('answer', [PROMPT, CALL, RESULT(HEADER(0, 1))],
    [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }]));
  const finished = await detail();
  assert.equal(finished.status, 'completed');
  assert.equal(finished.captureComplete, true);
}));

test('the same prompt asked in two Claude Code sessions opens two turns, each with its own tool loop', () => withStore((store) => {
  const system = { role: 'system', content: 'agent rules' };
  const first = (id, text = 'run the tests') => store.recordExchange(exchange(id, [{ role: 'user', content: text }, system],
    [{ type: 'function_call', call_id: `call-${id}`, name: 'Bash', arguments: '{}' }]));
  const next = (id, call, text = 'run the tests') => store.recordExchange(exchange(id, [{ role: 'user', content: text }, system,
    { role: 'assistant', content: [{ type: 'tool_use', id: call, name: 'Bash', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: call, content: 'ok' }] }], []));
  const turn = (id) => one(store, 'SELECT turn_id FROM agent_exchanges WHERE id = ?', id).turn_id;
  first('a1'); next('a2', 'call-a1');
  first('b1'); next('b2', 'call-b1');
  assert.equal(turn('a1'), turn('a2'));
  assert.equal(turn('b1'), turn('b2'));
  assert.notEqual(turn('a1'), turn('b1'), 'a second run of the same prompt is its own turn');

  // Different prompts interleaved keep their own loops.
  first('c1', 'lint it'); first('d1', 'build it'); next('c2', 'call-c1', 'lint it'); next('d2', 'call-d1', 'build it');
  assert.equal(turn('c1'), turn('c2'));
  assert.equal(turn('d1'), turn('d2'));
  assert.notEqual(turn('c1'), turn('d1'));
  assert.equal(new Set([turn('a1'), turn('b1'), turn('c1'), turn('d1')]).size, 4);
}));

test('a background request between two sessions opens no turn and joins none', () => withStore((store) => {
  const system = { role: 'system', content: 'agent rules' };
  store.recordExchange(exchange('s1', [{ role: 'user', content: 'run the tests' }, system], []));
  store.recordExchange(exchange('job', [{ role: 'user', content: 'Generate a concise, single-line task title of at most 36 characters\n\nUser prompt:\nrun the tests' }], []));
  store.recordExchange(exchange('s2', [{ role: 'user', content: 'run the tests' }, system], []));
  const turn = (id) => one(store, 'SELECT turn_id FROM agent_exchanges WHERE id = ?', id).turn_id;
  assert.equal(turn('job'), null);
  assert.notEqual(turn('s1'), turn('s2'));
}));

