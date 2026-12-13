import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { exportCommand, formatHint, formatTraceMarkdown, formatTraceJson } from '../src/export.mjs';

const tempDir = mkdtempSync(join(tmpdir(), 'raytrace-export-test-'));
const dbFile = join(tempDir, 'evidence.db');
process.env.RAYTRACE_HOME = tempDir;

after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

const PROMPT = { role: 'user', type: 'message', content: 'Run `npm test` & check <script>alert(1)</script>' };
const CALL = { type: 'function_call', call_id: 'call_1', name: 'bash', arguments: '{"command":"npm test"}' };
const RESULT = { type: 'function_call_output', call_id: 'call_1', output: 'Tests passed: 42\n```js\nconsole.log(true);\n```' };

function createTestRecord(turnId, sessionId, status = 'completed') {
  const at = Date.now();
  return {
    event_type: 'model.exchange',
    span_id: turnId,
    trace_id: turnId,
    session_id: sessionId,
    session_started_at: new Date(at - 1000).toISOString(),
    provider: 'anthropic',
    route: '/v1/messages',
    method: 'POST',
    timestamp: new Date(at).toISOString(),
    completed_at: new Date(at + 200).toISOString(),
    metrics: { cost: null, input_tokens: 15, output_tokens: 30 },
    request: {
      headers: { 'content-type': 'application/json' },
      bytes: 120,
      sha256: 'req_sha',
      payload: { model: 'claude-3-5-sonnet', input: [PROMPT] }
    },
    response: {
      status: 200,
      headers: {},
      bytes: 250,
      sha256: 'res_sha',
      payload: { output: [CALL, { type: 'message', content: 'Here is the result.' }] }
    }
  };
}

test('exportCommand rejects missing trace ID and invalid format', async () => {
  await assert.rejects(() => exportCommand(null), /Trace ID is required/);
  await assert.rejects(() => exportCommand('   '), /Trace ID is required/);
  await assert.rejects(() => exportCommand('trace_123', { format: 'yaml' }), /Invalid format: yaml/);
});

test('openEvidenceStore with readOnly: true does not modify the database or write journal', async () => {
  // Create and seed with a writable store first
  const writer = openEvidenceStore(dbFile);
  writer.recordExchange(createTestRecord('turn_readonly_1', 'sess_ro'));
  writer.close();

  const statBefore = statSync(dbFile);
  // Set fixed mtime in the past
  const past = new Date(Date.now() - 60_000);
  utimesSync(dbFile, past, past);
  const timeBefore = statSync(dbFile).mtimeMs;

  // Open read-only
  const roStore = openEvidenceStore(dbFile, { readOnly: true });
  assert.equal(roStore.journal, 'read-only');
  const rows = roStore.turnExchanges('turn_readonly_1');
  assert.equal(rows.length, 1);
  roStore.close();

  const timeAfter = statSync(dbFile).mtimeMs;
  assert.equal(timeAfter, timeBefore);
});

test('formats trace in Markdown with proper escaping and preserves status', async () => {
  const writer = openEvidenceStore(dbFile);
  const record = createTestRecord('turn_md_1', 'sess_md');
  writer.recordExchange(record);
  writer.recordToolResult('call_1', RESULT, { exchangeId: 'turn_md_1' });
  const turnId = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('turn_md_1').turn_id;
  writer.db.prepare('UPDATE agent_turns SET status = ? WHERE id = ?').run('completed', turnId);
  writer.close();

  const md = await exportCommand(turnId, { format: 'markdown' });
  assert.match(md, new RegExp(`# Trace ${turnId}`));
  assert.match(md, /\*\*Status:\*\*\s*`completed`/);
  assert.match(md, /\*\*Model:\*\*\s*`claude-3-5-sonnet`/);
  assert.match(md, /\*\*Cost:\*\*\s*`unknown`/); // null cost as unknown, not zero
  assert.match(md, /Run `npm test`/);
  assert.match(md, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/); // HTML escaped
});

test('formats trace in JSON with expected structure and export metadata', async () => {
  const writer = openEvidenceStore(dbFile);
  const turnId = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('turn_md_1').turn_id;
  writer.close();

  const jsonStr = await exportCommand(turnId, { format: 'json' });
  const data = JSON.parse(jsonStr);
  assert.equal(data.version, '1.0.0');
  assert.equal(data.trace.id, turnId);
  assert.equal(data.trace.model, 'claude-3-5-sonnet');
  assert.equal(data.trace.status, 'completed');
  assert.ok(Array.isArray(data.trace.events));
  assert.ok(Array.isArray(data.trace.requests));
});

test('JSON export retains recorded step identity so tool events can be joined to their verification', async () => {
  const writer = openEvidenceStore(dbFile);
  const record = createTestRecord('identity-exchange', 'identity-session');
  writer.recordExchange(record);
  const turnId = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get(record.span_id).turn_id;
  writer.close();
  const { trace } = JSON.parse(await exportCommand(turnId, { format: 'json' }));
  const call = trace.events.find((event) => event.title.startsWith('Tool call:'));
  const verification = trace.call_verifications.find((entry) => entry.call_id === 'call_1');
  assert.equal(call.exchange_id, verification.exchange_id);
  assert.equal(call.output_index, verification.output_index);
  assert.equal(call.output_index, 0);
  assert.ok(trace.events.some((event) => !Object.hasOwn(event, 'output_index')));
});

test('exports a recorded exchange as OTLP through the command', async () => {
  const writer = openEvidenceStore(dbFile);
  const turnId = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('turn_md_1').turn_id;
  writer.recordSnapshot({ sessionId: turnId, snapshot: { taken_on: 'tool', call_id: 'call_1', commit: 'abc', changed: true,
    taken_at: new Date().toISOString(), changes: [{ path: 'src/example.js', status: 'M', added: 2, removed: 1 }] } });
  writer.close();
  const outFile = join(tempDir, 'trace-otlp.json');
  await exportCommand(turnId, { format: 'otlp', output: outFile });
  const spans = JSON.parse(readFileSync(outFile, 'utf8')).resourceSpans[0].scopeSpans[0].spans;
  const request = spans.find((s) => s.name === 'chat claude-3-5-sonnet');
  const tool = spans.find((s) => s.name === 'execute_tool bash');
  assert.ok(request);
  assert.ok(tool);
  assert.equal(tool.parentSpanId, request.spanId);
  assert.ok(tool.events.some((event) => event.name === 'runtime.file.change' && event.attributes.some((attribute) => attribute.key === 'file.path' && attribute.value.stringValue === 'src/example.js')));
});

test('exports token counts saved by the proxy metrics collector', async () => {
  const writer = openEvidenceStore(dbFile);
  const record = createTestRecord('turn_metrics', 'sess_metrics');
  record.metrics = { input: 15, output: 30, cost: 0, durationMs: 200 };
  writer.recordExchange(record);
  const turnId = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get(record.span_id).turn_id;
  writer.close();
  const json = JSON.parse(await exportCommand(turnId, { format: 'json' }));
  assert.equal(json.trace.requests[0].input_tokens, 15);
  assert.equal(json.trace.requests[0].output_tokens, 30);
  const markdown = await exportCommand(turnId, { format: 'markdown' });
  assert.match(markdown, /15 input · 30 output/);
});

test('exportCommand writes output file with mode 0o600 and refuses to overwrite', async () => {
  const writer = openEvidenceStore(dbFile);
  const turnId = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('turn_md_1').turn_id;
  writer.close();

  const outFile = join(tempDir, 'exported.md');
  await exportCommand(turnId, { format: 'markdown', output: outFile });
  assert.ok(existsSync(outFile));

  if (process.platform !== 'win32') {
    const mode = statSync(outFile).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // Refuse overwrite
  await assert.rejects(
    () => exportCommand(turnId, { format: 'markdown', output: outFile }),
    /File already exists/
  );
});

test('tool results remain scoped to owning session when call_ids collide', async () => {
  const writer = openEvidenceStore(dbFile);
  const turnA = 'turn_collision_a';
  const turnB = 'turn_collision_b';
  const sessA = 'sess_coll_a';
  const sessB = 'sess_coll_b';

  const recA = createTestRecord(turnA, sessA);
  const recB = createTestRecord(turnB, sessB);

  writer.recordExchange(recA);
  writer.recordToolResult('call_1', { output: 'RESULT_FROM_SESSION_A' }, { exchangeId: turnA });

  writer.recordExchange(recB);
  writer.recordToolResult('call_1', { output: 'RESULT_FROM_SESSION_B' }, { exchangeId: turnB });

  const turnIdA = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get(turnA).turn_id;
  const turnIdB = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get(turnB).turn_id;
  writer.close();

  const mdA = await exportCommand(turnIdA, { format: 'markdown' });
  const mdB = await exportCommand(turnIdB, { format: 'markdown' });

  assert.ok(mdA.includes('RESULT_FROM_SESSION_A'));
  assert.ok(!mdA.includes('RESULT_FROM_SESSION_B'));
  assert.ok(mdB.includes('RESULT_FROM_SESSION_B'));
  assert.ok(!mdB.includes('RESULT_FROM_SESSION_A'));
});

test('raytrace export prints other formats hint after writing a file, and skips hint when stdout is piped', async () => {
  const writer = openEvidenceStore(dbFile);
  const turnId = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('turn_md_1').turn_id;
  writer.close();

  assert.equal(formatHint('markdown'), 'Other formats: --format json|html|otlp');
  assert.equal(formatHint('json'), 'Other formats: --format markdown|html|otlp');
  assert.equal(formatHint('html'), 'Other formats: --format markdown|json|otlp');
  assert.equal(formatHint('otlp'), 'Other formats: --format markdown|json|html');

  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const env = { ...process.env, RAYTRACE_HOME: tempDir, RAYTRACE_NO_UPDATE_CHECK: '1' };
  const runCli = (args) => {
    const result = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', cli, ...args],
      { encoding: 'utf8', env },
    );
    assert.ifError(result.error);
    return result;
  };

  // Writing to a file prints one short hint line listing the other formats.
  const outMd = join(tempDir, 'hint-test.md');
  const fileRun = runCli(['export', turnId, '--output', outMd]);
  assert.equal(fileRun.status, 0, fileRun.stderr);
  assert.equal(fileRun.stdout, '');
  assert.equal(fileRun.stderr.trim(), 'Other formats: --format json|html|otlp');
  assert.ok(!readFileSync(outMd, 'utf8').includes('Other formats:'));

  const outHtml = join(tempDir, 'hint-test.html');
  const htmlRun = runCli(['export', turnId, '--format', 'html', '--output', outHtml]);
  assert.equal(htmlRun.status, 0, htmlRun.stderr);
  assert.equal(htmlRun.stderr.trim(), 'Other formats: --format markdown|json|otlp');

  // Piped stdout (non-TTY) omits the hint so scripts receive clean output.
  const pipedJson = runCli(['export', turnId, '--format', 'json']);
  assert.equal(pipedJson.status, 0, pipedJson.stderr);
  assert.equal(pipedJson.stderr, '');
  assert.equal(JSON.parse(pipedJson.stdout).trace.id, turnId);

  const pipedMd = runCli(['export', turnId]);
  assert.equal(pipedMd.status, 0, pipedMd.stderr);
  assert.equal(pipedMd.stderr, '');
  assert.ok(!pipedMd.stdout.includes('Other formats:'));

  // Interactive TTY stdout prints the hint on stderr while keeping stdout clean.
  const ttyOut = [];
  const ttyHints = [];
  await exportCommand(turnId, { format: 'json' }, {
    stdout: { isTTY: true },
    log: (text) => ttyOut.push(text),
    hint: (line) => ttyHints.push(line),
  });
  assert.equal(JSON.parse(ttyOut.join('\n')).trace.id, turnId);
  assert.deepEqual(ttyHints, ['Other formats: --format markdown|html|otlp']);
});

test('preserves timeline event detail and optional status across readTraces and exportCommand', async () => {
  // A legacy capture can contain a token that spans the preview cutoff.
  const tokenBody = ['A1b2C3d4E5f6', 'G7h8I9j0K1l2', 'M3n4O5p6Q7r8'].join('');
  const token = 'gh' + 'p_' + tokenBody;
  const record = createTestRecord('span_detail_1', 'sess_detail_1');
  record.response.payload.output[0] = {
    ...CALL,
    arguments: JSON.stringify({ command: `echo ${'x'.repeat(60)} ${token}` }),
  };
  const writer = openEvidenceStore(dbFile, { redaction: { enabled: false } });
  writer.recordExchange(record);
  const turnId = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('span_detail_1').turn_id;
  writer.close();

  const { readTraces } = await import('../proxy/trace-view.mjs');
  const ro = openEvidenceStore(dbFile, { readOnly: true });
  const [sourceTrace] = await readTraces(ro, { turnId, includeHistory: true, evidence: true });
  ro.close();
  const sourceDetail = sourceTrace.events.find((ev) => ev.title === 'Tool call: bash').detail;
  assert.ok(sourceDetail.includes(tokenBody.slice(0, 10)));
  assert.ok(!sourceDetail.includes(token));

  const jsonParsed = JSON.parse(await exportCommand(turnId, { format: 'json' }));
  const contextEv = jsonParsed.trace.events.find((ev) => ev.title === 'Context assembled');
  assert.ok(contextEv);
  assert.match(contextEv.detail, /claude-3-5-sonnet/);
  assert.equal('status' in contextEv, false);

  const toolCallEv = jsonParsed.trace.events.find((ev) => ev.title === 'Tool call: bash');
  assert.ok(toolCallEv);
  assert.match(toolCallEv.detail, /\[REDACTED:github_token\]/);
  assert.ok(!toolCallEv.detail.includes(tokenBody.slice(0, 10)));

  const mdOut = await exportCommand(turnId, { format: 'markdown' });
  const timelineSection = mdOut.split('## Timeline & Tool Calls')[1].split('## Observed Execution')[0];
  assert.doesNotMatch(timelineSection, /\*\*Status:\*\*\s*`unknown`/);
  assert.match(timelineSection, /\*\*Detail:\*\*/);
  const detailLines = timelineSection.split('\n').filter((line) => line.startsWith('- **Detail:**'));
  assert.ok(detailLines.some((line) => line.includes('[REDACTED:github_token]')));
  assert.ok(detailLines.every((line) => !line.includes(tokenBody.slice(0, 10))));
});

test('handles explicit status, empty/missing detail, multiline detail, and Markdown escaping', () => {
  const trace = {
    id: 'trace_ev_edge',
    provider: 'anthropic',
    model: 'claude-3-5-sonnet',
    events: [
      { kind: 'command', title: 'Explicit status', status: 'verified', detail: 'line1\nline2 `code` *bold* <tag>', time: '2026-12-08T00:00:00.000Z' },
      { kind: 'model', title: 'Empty detail', detail: '', time: '2026-12-08T00:00:01.000Z' },
      { kind: 'model', title: 'Missing detail', time: '2026-12-08T00:00:02.000Z' },
    ],
  };

  const json = JSON.parse(formatTraceJson(trace));
  assert.equal(json.trace.events[0].status, 'verified');
  assert.equal(json.trace.events[0].detail, 'line1\nline2 `code` *bold* <tag>');
  assert.equal('detail' in json.trace.events[1], false);
  assert.equal('detail' in json.trace.events[2], false);
  assert.equal('status' in json.trace.events[2], false);

  const md = formatTraceMarkdown(trace);
  assert.match(md, /\*\*Status:\*\*\s*`verified`/);
  assert.ok(md.includes('- **Detail:** ``line1 line2 `code` *bold* <tag>``'));
  assert.doesNotMatch(md.split('### Empty detail')[1], /\*\*Detail:\*\*/);
  assert.doesNotMatch(md.split('### Empty detail')[1], /\*\*Status:\*\*/);
});

test('exportCommand resolves local sandbox .raytrace/egress.yaml from outside project cwd across JSON, Markdown, and HTML', async (t) => {
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { openEvidenceStore } = await import('../proxy/evidence-store.mjs');
  const { sandboxFactPage } = await import('../proxy/gvisor-forwarder.mjs');

  const root = mkdtempSync(join(tmpdir(), 'rt-export-egress-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectDir = join(root, 'project');
  const outsideDir = join(root, 'outside');
  const homeDir = join(root, 'home');
  mkdirSync(join(projectDir, '.raytrace'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(projectDir, '.raytrace', 'egress.yaml'), 'mode: enforce\ndefault: deny\nrules:\n  - action: allow\n    domain: api.github.com\n');

  const sid = 'rtp-' + 'ee'.repeat(16);
  writeFileSync(join(homeDir, 'sandboxes.json'), JSON.stringify({ [sid]: { name: 'ebox', root: projectDir } }));
  const store = openEvidenceStore(join(homeDir, 'evidence.db'));
  const ts = Date.parse('2026-12-09T12:00:00.000Z');
  store.recordExchange({
    event_type: 'model.exchange',
    span_id: 'ex_eg_1',
    trace_id: 'turn_eg_1',
    session_id: sid,
    session_started_at: new Date(ts).toISOString(),
    provider: 'anthropic',
    route: '/v1/messages',
    method: 'POST',
    timestamp: new Date(ts).toISOString(),
    completed_at: new Date(ts + 100).toISOString(),
    request: { headers: {}, bytes: 20, sha256: 'reg1', payload: { model: 'claude-sonnet-4', input: [{ role: 'user', content: 'fetch external endpoint' }] } },
    response: { status: 200, headers: {}, bytes: 20, sha256: 'seg1', payload: { output: [{ type: 'function_call', call_id: 'c_eg_1', name: 'Bash', arguments: JSON.stringify({ command: 'curl https://evil.example' }) }] } },
  });
  const page = sandboxFactPage({
    facts: [{ id: 1, fact_id: 'n1', kind: 'network', name: 'evil.example', port: 443, call_id: 'c_eg_1', last_ns: String((ts + 50) * 1e6) }],
  });
  store.recordActivityFacts({ containerId: 'e'.repeat(64), projectId: sid, facts: page.facts });
  const turnId = store.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('ex_eg_1').turn_id;
  store.close();

  const runExport = (format) => spawnSync(process.execPath, [join(process.cwd(), 'bin/raytrace.mjs'), 'export', turnId, '--format', format], {
    cwd: outsideDir,
    env: { ...process.env, RAYTRACE_HOME: homeDir },
    encoding: 'utf8',
  });

  const jsonCli = runExport('json');
  assert.equal(jsonCli.status, 0, jsonCli.stderr);
  const parsed = JSON.parse(jsonCli.stdout);
  assert.equal(parsed.trace.call_verifications[0].egress_violations.some((v) => v.destination === 'evil.example:443' && v.action === 'deny'), true);
  assert.deepEqual(parsed.trace.egress_policy?.denied, ['evil.example:443']);

  const mdCli = runExport('markdown');
  assert.equal(mdCli.status, 0, mdCli.stderr);
  assert.match(mdCli.stdout, /`evil\.example:443`.*denied by egress policy/);

  const htmlCli = runExport('html');
  assert.equal(htmlCli.status, 0, htmlCli.stderr);
  assert.match(htmlCli.stdout, /evil\.example:443<\/code> <span class="badge bad">denied<\/span>/);
});
