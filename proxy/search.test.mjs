import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from './evidence-store.mjs';
import { parseSearchQuery, reportedOutcome, combineOutcomes, pathsFromText } from './search.mjs';
import { failureSignature } from './failure-signature.mjs';

const SESSION = 'rtp-' + 'f'.repeat(32);
const CONTAINER = 'c'.repeat(64);
const PROMPT = { role: 'user', type: 'message', content: 'In /workspace/demo, run npm test and fix notes.md.' };
const CALL = { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"cd /workspace/demo && npm test"}' };
const EDIT = { type: 'tool_use', call_id: 'call_2', name: 'Edit', input: { file_path: '/workspace/demo/notes.md', old_string: 'a', new_string: 'b' } };
const RESULT = (call_id, output) => ({ type: 'function_call_output', call_id, output });
const HEADER = (code, body) => `Wall time: 0.4 seconds\nProcess exited with code ${code}\nOutput:\n${body}`;

let clock = 0;
const exchange = (id, input, output, { status = 200 } = {}) => ({
  event_type: 'model.exchange', span_id: id, trace_id: 't', session_id: SESSION, session_started_at: new Date(0).toISOString(),
  provider: 'openrouter', route: '/v1/responses', method: 'POST',
  timestamp: new Date(1_790_000_000_000 + (clock += 1000)).toISOString(),
  completed_at: new Date(1_790_000_000_000 + clock + 400).toISOString(), metrics: { cost: 0.001 },
  request: { headers: {}, bytes: 10, sha256: 'req', payload: { model: 'qwen', tools: [], input } },
  response: { status, headers: {}, bytes: 20, sha256: 'res', payload: { output } },
});

async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'raytace-search-'));
  const file = join(dir, 'evidence.db');
  const store = openEvidenceStore(file);
  try { await run(store, file); } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}

const FAILING = HEADER(1, "Error: Cannot find module './missing.js'");

function captureFailing(store, reported = FAILING) {
  store.recordExchange(exchange('e1', [PROMPT], [CALL, EDIT]));
  store.recordExchange(exchange('e2', [PROMPT, CALL, RESULT('call_1', reported), EDIT, { type: 'tool_result', call_id: 'call_2', content: 'edited' }],
    [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }]));
}

test('parser: fields, phrases, negation, pipes, unknown fields', () => {
  const parsed = parseSearchQuery('outcome:failed tool:Bash "permission denied" -flaky exit:>=1 bogus:x');
  assert.deepEqual(parsed.filters, [
    { field: 'outcome', value: 'failed', negated: false },
    { field: 'tool', value: 'Bash', negated: false },
    { field: 'exit_code', value: '>=1', negated: false },
  ]);
  assert.equal(parsed.text.length, 3); // phrase, -flaky, bogus:x as text
  assert.deepEqual(parsed.errors, ['Unknown field: bogus']);
  assert.deepEqual(parseSearchQuery('failed | stats count by tool').pipe, { type: 'stats', agg: 'count', by: 'tool' });
  assert.deepEqual(parseSearchQuery('x | timechart count by model span=1d').pipe, { type: 'timechart', by: 'model', spanMs: 86_400_000 });
  assert.equal(parseSearchQuery('perm*').text[0].prefix, true);
  for (const url of ['http://127.0.0.1:8797/raytace/version', 'https://api.example.com/v1/health']) {
    const urlParsed = parseSearchQuery(url);
    assert.deepEqual(urlParsed.filters, []);
    assert.deepEqual(urlParsed.errors, []);
    assert.deepEqual(urlParsed.text, [{ value: url, phrase: false, prefix: false, negated: false }]);
  }
  assert.deepEqual(parseSearchQuery('http:200').filters, [{ field: 'http_status', value: '200', negated: false }]);
});

test('invalid numeric search filters cannot silently broaden results', async () => {
  await withStore((store) => {
    store.recordExchange(exchange('numeric-filter', [PROMPT], [CALL]));
    for (const q of ['exit:banana', 'http:', 'http:>=abc', '-exit:banana', 'http:9007199254740992']) {
      const result = store.search({ q });
      assert.equal(result.total, 0, q);
      assert.match(result.errors.join(' '), /Invalid (exit_code|http_status) number/, q);
    }
    assert.ok(store.search({ q: 'http:200' }).total > 0);
    assert.equal(store.search({ q: 'http:>=400' }).total, 0);
    assert.ok(store.search({ q: '-http:>=400' }).total > 0);
  });
});

test('invalid inline date filters do not silently broaden search results', async () => {
  await withStore((store) => {
    store.recordExchange(exchange('date-filter', [PROMPT], [CALL]));
    for (const q of ['after:banana', 'before:', 'after:2026-02-30', '-after:banana']) {
      const result = store.search({ q });
      assert.equal(result.total, 0, q);
      assert.match(result.errors.join(' '), /Invalid (after|before) date/, q);
    }
    assert.equal(store.search({ q: 'after:2024-02-29' }).total > 0, true);
    assert.equal(store.search({ q: 'before:2020-01-01' }).total, 0);
  });
});

test('outcome truth table: missing evidence stays unknown', () => {
  assert.equal(combineOutcomes('ok', 'failed'), 'failed');
  assert.equal(combineOutcomes('failed', 'ok'), 'failed');
  assert.equal(combineOutcomes('ok', 'unknown'), 'ok');
  assert.equal(combineOutcomes('unknown', 'ok'), 'ok');
  assert.equal(combineOutcomes('unknown', 'unknown'), 'unknown');
  assert.equal(reportedOutcome(null), 'unknown');
  assert.equal(reportedOutcome({ type: 'function_call_output', output: HEADER(2, 'boom') }), 'failed');
  assert.equal(reportedOutcome({ type: 'function_call_output', output: HEADER(0, 'fine') }), 'ok');
  assert.equal(reportedOutcome({ type: 'tool_result', is_error: true, content: 'no' }), 'failed');
});

test('failure signatures cluster volatile parts, split distinct errors', () => {
  const a = failureSignature({ errorText: 'Error: ENOENT open /Users/a/proj/src/index.js', exitCode: 1, toolName: 'Bash' });
  const b = failureSignature({ errorText: 'Error: ENOENT open /home/b/other/src/index.js', exitCode: 1, toolName: 'Bash' });
  const c = failureSignature({ errorText: 'TypeError: x is not a function', exitCode: 1, toolName: 'Bash' });
  assert.equal(a.signature, b.signature);
  assert.notEqual(a.signature, c.signature);
  const headed = failureSignature({ errorText: FAILING, exitCode: 1, toolName: 'exec_command' });
  assert.match(headed.label, /cannot find module/);
  assert.equal(failureSignature({ errorText: '' }), null);
});

test('captured failure is indexed and searchable by outcome, text and file', () => withStore((store) => {
  captureFailing(store);
  const failed = store.search({ q: 'outcome:failed kind:call' });
  assert.equal(failed.mode, 'events');
  assert.equal(failed.total, 1);
  const [hit] = failed.hits;
  assert.equal(hit.tool_name, 'exec_command');
  assert.equal(hit.outcome_reported, 'failed');
  assert.equal(hit.outcome_observed, 'unknown');
  assert.equal(hit.exit_code, 1);
  assert.ok(hit.failure_signature);
  assert.equal(hit.turn_id.length > 0, true);
  assert.equal(hit.external_call_id, 'call_1');

  assert.equal(store.search({ q: '"cannot find module"' }).total, 1);
  assert.equal(store.search({ q: 'missing' }).total >= 1, true);
  assert.equal(store.search({ q: 'missing -module' }).total, 0);
  assert.equal(store.search({ q: 'tool:Edit' }).total, 1);
  assert.equal(store.search({ q: 'file:notes.md' }).total, 1);
  assert.deepEqual([...pathsFromText('node src/parser.js && cat ./a/b.test.ts; echo v1.2 done')], ['src/parser.js', './a/b.test.ts']);
  assert.equal(store.search({ q: 'exit:1' }).total, 1);
  assert.equal(store.search({ q: 'exit:>=2' }).total, 0);
  assert.equal(store.search({ q: 'kind:turn outcome:failed' }).total, 1, 'turn inherits its failed call');
  assert.equal(failed.summary.failed, 1);
  assert.ok(failed.facets.tool.some((f) => f.value === 'exec_command'));
  assert.ok(failed.histogram.length >= 1);
}));

test('agent reported ok but sandbox saw failure is findable as a mismatch', () => withStore((store) => {
  captureFailing(store, HEADER(0, '1 passing'));
  const [candidate] = store.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId: SESSION });
  const t = candidate.window_start + 100;
  const proc = store.recordProcessStart({ containerId: CONTAINER, projectId: SESSION,
    raw: { event_id: 1, kind: 'exec_succeeded', pid: 108, ppid: 10, argv: ['/bin/bash', '-c', 'npm test'], container_id: CONTAINER, process_start_ns: '1000', timestamp_ns: String(BigInt(t) * 1_000_000n) }, startedMs: t });
  store.attribute({ toolCallId: candidate.call_id, eventId: proc.eventId, method: 'window', score: 1, windowStartMs: candidate.window_start, windowEndMs: candidate.window_end });
  store.recordProcessExit({ containerId: CONTAINER,
    raw: { event_id: 2, kind: 'process_exit', pid: 108, container_id: CONTAINER, process_start_ns: '1000', exit_code: 1, timestamp_ns: String(BigInt(t + 300) * 1_000_000n) }, endedMs: t + 300, exit_code: 1 });

  const mismatch = store.search({ q: 'reported:ok observed:failed' });
  assert.equal(mismatch.total, 1);
  assert.equal(mismatch.hits[0].outcome, 'failed');
  assert.equal(mismatch.hits[0].exit_code, 1);
  assert.equal(mismatch.summary.mismatched, 1);
}));

test('unanswered call with no process stays unknown, pipes aggregate', () => withStore((store) => {
  store.recordExchange(exchange('e1', [PROMPT], [CALL]));
  const unknown = store.search({ q: 'outcome:unknown kind:call' });
  assert.equal(unknown.total, 1);
  assert.equal(unknown.hits[0].failure_signature, null);

  captureFailing(store);
  const stats = store.search({ q: '| stats count by outcome' });
  assert.equal(stats.mode, 'stats');
  assert.ok(stats.rows.some((row) => row.key === 'failed' && row.count >= 1));
  const chart = store.search({ q: 'failed | timechart count by tool span=1d' });
  assert.equal(chart.mode, 'timechart');
  assert.ok(chart.rows.length >= 1);

  const clusters = store.failureSignatures({});
  assert.equal(clusters.length, 1);
  assert.match(clusters[0].label, /cannot find module/);
}));

test('backfill fills the index for captures that predate it; reindex rebuilds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'raytace-search-backfill-'));
  const file = join(dir, 'evidence.db');
  try {
    const first = openEvidenceStore(file);
    captureFailing(first);
    first.db.exec('DELETE FROM search_events');
    assert.equal(first.search({ q: 'outcome:failed' }).total, 0);
    first.close();
    const reopened = openEvidenceStore(file);
    try {
      assert.equal(reopened.search({ q: 'outcome:failed kind:call' }).total, 1, 'reopen backfills');
      reopened.db.exec('DELETE FROM search_events');
      assert.ok(reopened.reindexSearch() >= 3);
      assert.equal(reopened.search({ q: 'outcome:failed kind:call' }).total, 1);
    } finally { reopened.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('searching bare URLs filters matching events instead of misparsing http: or https:', () => withStore((store) => {
  const urlCall = { type: 'function_call', call_id: 'call_url', name: 'bash', arguments: '{"cmd":"curl -s http://127.0.0.1:8797/health"}' };
  const otherCall = { type: 'function_call', call_id: 'call_other', name: 'bash', arguments: '{"cmd":"ls -la src/"}' };
  store.recordExchange(exchange('e_url', [PROMPT], [urlCall]));
  store.recordExchange(exchange('e_other', [PROMPT], [otherCall]));

  const httpHit = store.search({ q: 'http://127.0.0.1' });
  assert.deepEqual(httpHit.errors, []);
  assert.equal(httpHit.total, 1);
  assert.equal(httpHit.hits[0].external_call_id, 'call_url');

  const httpsMiss = store.search({ q: 'https://api.example.com/v1/health' });
  assert.deepEqual(httpsMiss.errors, []);
  assert.equal(httpsMiss.total, 0);
}));

test('failureSignatures scopes sample_turn and sample_call to the requested time window', () => withStore((store) => {
  const mkTimed = (id, tsMs, session, input, output) => ({
    event_type: 'model.exchange', span_id: id, trace_id: id, session_id: session,
    session_started_at: new Date(tsMs).toISOString(),
    provider: 'openrouter', route: '/v1/responses', method: 'POST',
    timestamp: new Date(tsMs).toISOString(),
    completed_at: new Date(tsMs + 100).toISOString(), metrics: { cost: 0.001 },
    request: { headers: {}, bytes: 10, sha256: `req-${id}`, payload: { model: 'qwen', tools: [], input } },
    response: { status: 200, headers: {}, bytes: 20, sha256: `res-${id}`, payload: { output } },
  });
  const tOld = 1_790_000_000_000;
  const tNew = 1_790_500_000_000;
  const oldCall = { type: 'function_call', call_id: 'call_win_old', name: 'exec_command', arguments: '{"cmd":"npm test"}' };
  const newCall = { type: 'function_call', call_id: 'call_win_new', name: 'exec_command', arguments: '{"cmd":"npm test"}' };

  store.recordExchange(mkTimed('ew1', tOld, SESSION, [PROMPT], [oldCall]));
  store.recordExchange(mkTimed('ew2', tOld + 500, SESSION, [PROMPT, oldCall, RESULT('call_win_old', FAILING)], []));
  const oldTurnId = store.db.prepare("SELECT turn_id FROM agent_exchanges WHERE id = 'ew1'").get().turn_id;

  const otherSession = `rtp-${'e'.repeat(32)}`;
  store.recordExchange(mkTimed('ew3', tNew, otherSession, [PROMPT], [newCall]));
  store.recordExchange(mkTimed('ew4', tNew + 500, otherSession, [PROMPT, newCall, RESULT('call_win_new', FAILING)], []));

  const inOldWindow = store.failureSignatures({ fromMs: tOld - 1000, toMs: tOld + 10_000 });
  assert.equal(inOldWindow.length, 1);
  assert.equal(inOldWindow[0].count, 1);
  assert.equal(inOldWindow[0].sample_turn, oldTurnId);
  assert.equal(inOldWindow[0].sample_call, 'call_win_old');
}));

test('failureSignatures orders by count DESC then last_ms DESC after sample join', () => withStore((store) => {
  const mkTimed = (id, tsMs, input, output) => ({
    event_type: 'model.exchange', span_id: id, trace_id: id, session_id: SESSION,
    session_started_at: new Date(tsMs).toISOString(),
    provider: 'openrouter', route: '/v1/responses', method: 'POST',
    timestamp: new Date(tsMs).toISOString(),
    completed_at: new Date(tsMs + 100).toISOString(), metrics: { cost: 0.001 },
    request: { headers: {}, bytes: 10, sha256: `req-${id}`, payload: { model: 'qwen', tools: [], input } },
    response: { status: 200, headers: {}, bytes: 20, sha256: `res-${id}`, payload: { output } },
  });
  const base = 1_791_000_000_000;
  const addErr = (tag, tsMs, errText) => {
    const c = { type: 'function_call', call_id: `call_${tag}`, name: 'exec_command', arguments: '{"cmd":"npm test"}' };
    store.recordExchange(mkTimed(`e_${tag}_1`, tsMs, [PROMPT], [c]));
    store.recordExchange(mkTimed(`e_${tag}_2`, tsMs + 200, [PROMPT, c, RESULT(`call_${tag}`, `Wall time: 0.2s\nProcess exited with code 1\nOutput:\n${errText}`)], []));
  };
  // Signature A: count 2, older last_ms; Signature B: count 1, newer last_ms; Signature C: count 1, older last_ms
  addErr('a1', base, 'Error: alpha missing');
  addErr('a2', base + 1000, 'Error: alpha missing');
  addErr('c1', base + 2000, 'TypeError: gamma failed');
  addErr('b1', base + 5000, 'SyntaxError: beta bad');

  const sigs = store.failureSignatures();
  assert.deepEqual(sigs.map((s) => [s.count, s.sample_call]), [
    [2, 'call_a2'],
    [1, 'call_b1'],
    [1, 'call_c1'],
  ]);
}));

test('-failed and -failure negate outcome:failed rather than matching only literal text', () => withStore((store) => {
  const mkTurn = (id, outputText, ok = true) => ({
    event_type: 'model.exchange', span_id: id, trace_id: id, session_id: SESSION,
    session_started_at: new Date(0).toISOString(),
    provider: 'openrouter', route: '/v1/responses', method: 'POST',
    timestamp: new Date(1_792_000_000_000 + (clock += 1000)).toISOString(),
    completed_at: new Date(1_792_000_000_000 + clock + 100).toISOString(),
    metrics: { cost: 0.001 },
    request: { headers: {}, bytes: 10, sha256: `req-${id}`, payload: { model: 'qwen', tools: [], input: [PROMPT] } },
    response: { status: ok ? 200 : 500, headers: {}, bytes: 20, sha256: `res-${id}`, payload: { output: [{ type: 'message', content: [{ type: 'output_text', text: outputText }] }] } },
  });
  store.recordExchange(mkTurn('pass_turn', 'All green', true));
  store.recordExchange(mkTurn('fail_turn_no_word', 'Internal server error', false));

  assert.deepEqual(parseSearchQuery('-failed').filters, [{ field: 'outcome', value: 'failed', negated: true }]);
  assert.deepEqual(parseSearchQuery('-failure').filters, [{ field: 'outcome', value: 'failed', negated: true }]);
  assert.deepEqual(parseSearchQuery('-"failed"').filters, []);
  assert.equal(parseSearchQuery('-"failed"').text[0]?.negated, true);

  const withoutFailed = store.search({ q: '-failed' });
  assert.equal(withoutFailed.total, 1);
  assert.equal(withoutFailed.hits.some((h) => h.exchange_id === 'fail_turn_no_word'), false);
  assert.equal(withoutFailed.hits.some((h) => h.exchange_id === 'pass_turn'), true);
}));

test('a known field with no value names the problem instead of answering zero', () => withStore(() => {
  // `tool:` compiled to `tool_name = ''` and matched nothing, while `file:`
  // compiled to `LIKE '%%'` and matched everything. Both answered confidently
  // and wrongly. Dates and numbers already named the empty value.
  for (const field of ['tool', 'outcome', 'reported', 'observed', 'model', 'category',
    'kind', 'provider', 'session', 'file', 'signature']) {
    const expected = [`Invalid ${field} filter: (empty)`];
    assert.deepEqual(parseSearchQuery(`${field}:`).errors, expected, `${field}:`);
    assert.deepEqual(parseSearchQuery(`-${field}:`).errors, expected, `-${field}:`);
  }
  // A field with a value is untouched.
  assert.deepEqual(parseSearchQuery('tool:Bash').errors, []);
  assert.deepEqual(parseSearchQuery('outcome:failed').errors, []);
  // The existing date and number messages are unchanged.
  assert.deepEqual(parseSearchQuery('exit_code:').errors, ['Invalid exit_code number: (empty)']);
  assert.deepEqual(parseSearchQuery('after:').errors, ['Invalid after date: (empty)']);
  assert.deepEqual(parseSearchQuery('before:').errors, ['Invalid before date: (empty)']);
}));

test('an enumerated field rejects a value the store can never contain', () => withStore(() => {
  // outcome/reported/observed hold failed|ok|unknown and kind holds
  // call|turn|proxy_error — both are CHECK constraints in schema/search.sql.
  // A misspelling compiled to an equality that matched nothing, so `outcome:fail`
  // answered "no matching events" instead of saying the value was wrong.
  const cases = [
    ['outcome:fail', 'outcome'],
    ['outcome:bogus', 'outcome'],
    ['reported:success', 'reported'],
    ['observed:zzz', 'observed'],
    ['kind:calls', 'kind'],
  ];
  for (const [query, field] of cases) {
    const errors = parseSearchQuery(query).errors;
    assert.equal(errors.length, 1, query);
    assert.match(errors[0], new RegExp(`^Invalid ${field} value: `), query);
  }
  // Every documented value still parses, and so do the two wildcard forms.
  for (const query of ['outcome:failed', 'outcome:ok', 'outcome:unknown', 'outcome:*',
    'outcome:f*', 'reported:failed', 'reported:ok', 'observed:unknown',
    'kind:call', 'kind:turn', 'kind:proxy_error', 'kind:*', 'kind:p*']) {
    assert.deepEqual(parseSearchQuery(query).errors, [], query);
  }
  // Free-text fields are untouched: any value is still a value.
  assert.deepEqual(parseSearchQuery('tool:Bash').errors, []);
  assert.deepEqual(parseSearchQuery('model:gpt-5').errors, []);
}));

test('failureSignatures honours an offset, so --signatures can page', async () => withStore((store) => {
  // `raytrace search --signatures` accepts --offset and passed it nowhere: the
  // query had no OFFSET and the function had no `offset` parameter, so page two
  // of the clusters was page one again, silently.
  const db = store.db;
  const ins = db.prepare(`INSERT INTO search_events
    (id, kind, ts_ms, session_id, turn_id, tool_name, outcome, outcome_reported, outcome_observed,
     failure_signature, signature_label, indexed_at_ms)
    VALUES (?, 'call', ?, ?, ?, 'Bash', 'failed', 'failed', 'failed', ?, ?, 1)`);
  // Counts differ, so ORDER BY count DESC is stable: epsilon 5x ... alpha 1x.
  ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].forEach((sig, i) => {
    for (let n = 0; n <= i; n += 1) {
      ins.run(`id-${sig}-${n}`, 1000 + i * 10 + n, 's1', `t-${sig}`, sig, `label ${sig}`);
    }
  });

  const all = store.failureSignatures({ limit: 20 });
  assert.deepEqual(all.map((s) => s.signature), ['epsilon', 'delta', 'gamma', 'beta', 'alpha']);

  const firstPage = store.failureSignatures({ limit: 2, offset: 0 });
  const secondPage = store.failureSignatures({ limit: 2, offset: 2 });
  assert.deepEqual(firstPage.map((s) => s.signature), ['epsilon', 'delta']);
  // Before the fix this returned epsilon, delta again -- the same page twice.
  assert.deepEqual(secondPage.map((s) => s.signature), ['gamma', 'beta']);
  const lastPage = store.failureSignatures({ limit: 2, offset: 4 });
  assert.deepEqual(lastPage.map((s) => s.signature), ['alpha']);
}));

test('RT-BUG-074: session:<prefix>* matches session_id and session_external prefixes safely', async () => withStore((store) => {
  const db = store.db;
  const ins = db.prepare(`INSERT INTO search_events
    (id, kind, ts_ms, session_id, session_external, turn_id, tool_name, outcome, outcome_reported, outcome_observed, indexed_at_ms)
    VALUES (?, 'turn', ?, ?, ?, ?, NULL, 'ok', 'ok', 'ok', 1)`);
  ins.run('ev-a1', 1000, 'rtp-alpha-001', 'ext-alpha-001', 't-a1');
  ins.run('ev-a2', 2000, 'rtp-alpha-002', 'ext-alpha-002', 't-a2');
  ins.run('ev-b1', 3000, 'rtp-beta-001', 'ext-beta-001', 't-b1');
  ins.run('ev-w1', 4000, 'rtp_100%wild', 'ext_100%wild', 't-w1');
  ins.run('ev-w2', 5000, 'rtpX100Ywild', 'extX100Ywild', 't-w2');

  // Exact match (both internal and external) preserved without trailing wildcard.
  assert.equal(store.search({ q: 'session:rtp-alpha-001' }).total, 1);
  assert.equal(store.search({ q: 'session:ext-alpha-001' }).total, 1);
  assert.equal(store.search({ q: 'session:rtp-alpha' }).total, 0);

  // Trailing * matches prefixes across multiple sessions for both columns.
  assert.equal(store.search({ q: 'session:rtp-alpha-*' }).total, 2);
  assert.equal(store.search({ q: 'session:ext-alpha-*' }).total, 2);
  assert.equal(store.search({ q: 'session:nonexistent-*' }).total, 0);

  // Literal SQL LIKE wildcards (% and _) must be escaped.
  assert.equal(store.search({ q: 'session:rtp_100%*' }).total, 1);
  assert.equal(store.search({ q: 'session:ext_100%*' }).total, 1);

  // Negated and combined filters.
  assert.equal(store.search({ q: 'kind:turn -session:rtp-alpha-*' }).total, 3);
  assert.equal(store.search({ q: 'kind:turn session:ext-alpha-*' }).total, 2);
}));

test('command groups use the first word across spaces and tabs', () => withStore((store) => {
  const commands = ['npm test', 'npm\ttest', 'npm  \t test', '\t npm test', '', 'git'];
  store.recordExchange(exchange('words', [PROMPT], commands.map((cmd, i) => ({
    ...CALL, call_id: 'word_' + i, arguments: JSON.stringify({ cmd }),
  }))));
  const stats = store.search({ q: 'kind:call | stats count by command' });
  assert.deepEqual(Object.fromEntries(stats.rows.map(r => [r.key, r.value])), { npm: 4, git: 1, '(none)': 1 });
  const chart = store.search({ q: 'kind:call | timechart count by command' });
  assert.deepEqual(Object.fromEntries(chart.series.map((name, i) => [name, chart.rows[0][chart.seriesKeys[i]]])),
    { npm: 4, git: 1, '(none)': 1 });
}));
