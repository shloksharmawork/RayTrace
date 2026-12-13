import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { exportCommand } from '../src/export.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatTraceOtlp, sendOtlp } from '../src/otlp-export.mjs';

const sample = {
  id: 'turn-1', provider: 'anthropic', startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:00:03Z',
  requests: [{ id: 'req-1', model: 'test-model', startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:01Z', input_tokens: 12, output_tokens: 4, cost: 0.025 }],
  events: [{ title: 'Tool call: bash', exchange_id: 'req-1', time: '2026-01-01T00:00:01Z', raw: JSON.stringify({ call_id: 'call-1', name: 'bash', arguments: 'private command' }) }],
  callVerifications: [{ exchange_id: 'req-1', call_id: 'call-1', verified: true, pid: 42, exit_code: 0, started_at: '2026-01-01T00:00:01Z', ended_at: '2026-01-01T00:00:02Z', file_confirmed: true,
    snapshot: { taken_at: '2026-01-01T00:00:02Z', changes: [{ path: 'src/a.js', status: 'M', added: 3, removed: 1 }] },
    activity: [{ kind: 'network', subject: 'example.com:443', effect: 'connect' }] }],
};

test('exports linked OTLP spans with semantic attributes and observed process evidence', () => {
  const text = formatTraceOtlp(sample);
  const spans = JSON.parse(text).resourceSpans[0].scopeSpans[0].spans;
  const [root, request, tool] = spans;
  assert.match(root.traceId, /^[a-f0-9]{32}$/);
  assert.equal(request.parentSpanId, root.spanId);
  assert.equal(tool.parentSpanId, request.spanId);
  assert.ok(spans.every((s) => s.traceId === root.traceId && /^[a-f0-9]{16}$/.test(s.spanId)));
  // OTLP/JSON encodes all AnyValue.int_value integers (int64) as decimal strings.
  assert.deepEqual(request.attributes.find((a) => a.key === 'gen_ai.usage.input_tokens').value, { intValue: '12' });
  assert.equal(request.startTimeUnixNano, '1767225600000000000');
  assert.deepEqual(tool.events.map((e) => e.name), ['runtime.process', 'runtime.file.observed', 'runtime.file.change', 'runtime.network']);
  assert.deepEqual(tool.events[2].attributes.find((a) => a.key === 'file.path').value, { stringValue: 'src/a.js' });
  assert.deepEqual(tool.events[3].attributes.find((a) => a.key === 'raytrace.activity.subject').value, { stringValue: 'example.com:443' });
  assert.doesNotMatch(text, /private command/);
  assert.equal(formatTraceOtlp(sample), text);
});

test('scopes reused call IDs to their exchange and clamps reversed timestamps', () => {
  const trace = { ...sample, requests: [...sample.requests, { ...sample.requests[0], id: 'req-2' }],
    events: [...sample.events, { ...sample.events[0], exchange_id: 'req-2' }],
    callVerifications: [...sample.callVerifications, { exchange_id: 'req-2', call_id: 'call-1', pid: 99,
      started_at: '2026-01-01T00:00:02Z', ended_at: '2026-01-01T00:00:01Z' }] };
  const spans = JSON.parse(formatTraceOtlp(trace)).resourceSpans[0].scopeSpans[0].spans;
  const tools = spans.filter((s) => s.name === 'execute_tool bash');
  assert.deepEqual(tools.map((s) => s.events[0].attributes.find((a) => a.key === 'process.pid').value.intValue), ['42', '99']);
  assert.equal(tools[1].startTimeUnixNano, tools[1].endTimeUnixNano);
});

test('scopes reused IDs in one exchange by output position', () => {
  const trace = { ...sample,
    events: [{ ...sample.events[0], output_index: 0 }, { ...sample.events[0], output_index: 1 }],
    callVerifications: [{ ...sample.callVerifications[0], output_index: 0, pid: 42 },
      { ...sample.callVerifications[0], output_index: 1, pid: 99 }] };
  const tools = JSON.parse(formatTraceOtlp(trace)).resourceSpans[0].scopeSpans[0].spans.filter(s => s.name === 'execute_tool bash');
  assert.deepEqual(tools.map(s => s.events[0].attributes.find(a => a.key === 'process.pid').value.intValue), ['42', '99']);
});

test('does not guess when old records omit positions for reused IDs', () => {
  const trace = { ...sample, events: [sample.events[0], sample.events[0]] };
  const tools = JSON.parse(formatTraceOtlp(trace)).resourceSpans[0].scopeSpans[0].spans.filter(s => s.name === 'execute_tool bash');
  assert.ok(tools.every(s => !s.events));
});

test('posts OTLP JSON and reports HTTP and partial rejection errors', async (t) => {
  const received = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ path: req.url, type: req.headers['content-type'], body });
      res.setHeader('content-type', 'application/json');
      const path = req.url.split('?')[0];
      if (path.startsWith('/error')) { res.writeHead(503); res.end('{}'); }
      else if (path.startsWith('/partial')) res.end('{"partialSuccess":{"rejectedSpans":"1","errorMessage":"bad span"}}');
      else res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const body = formatTraceOtlp(sample);
  await sendOtlp(body, `${endpoint}/v1/traces`);
  assert.deepEqual(received[0], { path: '/v1/traces', type: 'application/json', body });
  await assert.rejects(sendOtlp(body, `${endpoint}/error`), /HTTP 503/);
  await assert.rejects(sendOtlp(body, `${endpoint}/partial`), /rejected 1 spans/);
  // A bare base is completed with /v1/traces; the error names the destination,
  // never the credential a collector URL can carry in its query.
  await sendOtlp(body, endpoint);
  assert.equal(received.at(-1).path, '/v1/traces');
  await assert.rejects(sendOtlp(body, `${endpoint}/error/v1/traces`), /returned HTTP 503/);
  await assert.rejects(sendOtlp(body, `${endpoint}/partial/v1/traces`), /rejected 1 spans/);
  await assert.rejects(sendOtlp(body, `${endpoint}/error/v1/traces?token=secret-1234`), (error) => {
    assert.match(error.message, /\/v1\/traces/);
    assert.doesNotMatch(error.message, /secret-1234/);
    return true;
  });
});

test('OTLP export recognizes tool_call_id on tool call events', () => {
  const otlp = JSON.parse(formatTraceOtlp({
    id: 'trace-otlp-chat',
    provider: 'openrouter',
    startedAt: '2026-12-08T00:00:00Z',
    endedAt: '2026-12-08T00:00:02Z',
    requests: [{ id: 'ex1', model: 'gpt-4o-mini', startedAt: '2026-12-08T00:00:00Z', completedAt: '2026-12-08T00:00:02Z' }],
    events: [{ kind: 'test', title: 'Tool call: Bash', exchange_id: 'ex1', output_index: 0, time: '2026-12-08T00:00:01Z', raw: JSON.stringify({ tool_call_id: 'call_chat_otlp', name: 'Bash' }) }],
    callVerifications: [{ exchange_id: 'ex1', call_id: 'call_chat_otlp', output_index: 0, verified: true, status: 'completed', pid: 44 }],
  }));
  const toolSpan = otlp.resourceSpans[0].scopeSpans[0].spans.find((s) => s.name === 'execute_tool Bash');
  assert.ok(toolSpan);
  assert.equal(toolSpan.attributes.find((a) => a.key === 'gen_ai.tool.call.id')?.value.stringValue, 'call_chat_otlp');
  assert.equal(toolSpan.events?.[0]?.name, 'runtime.process');
});

test('marks span kinds and leaves status unset unless verified or errored', () => {
  const spans = JSON.parse(formatTraceOtlp({ ...sample, status: 'failed',
    callVerifications: [{ ...sample.callVerifications[0], status: 'failed', exit_code: 2 }] })).resourceSpans[0].scopeSpans[0].spans;
  const [root, request, tool] = spans;
  // 2 = SERVER for the session, 3 = CLIENT for the calls it made, so viewers nest them.
  assert.deepEqual([root.kind, request.kind, tool.kind], [2, 3, 3]);
  // Failed turn and failed tool call get error (2); model call with unknown outcome stays unset (0).
  assert.deepEqual([root.status.code, request.status.code, tool.status.code], [2, 0, 2]);
  // Verified tool call gets OK (1); unverified tool call stays unset (0).
  const verifiedSpans = JSON.parse(formatTraceOtlp(sample)).resourceSpans[0].scopeSpans[0].spans;
  assert.deepEqual(verifiedSpans.slice(0, 3).map((s) => s.status.code), [0, 0, 1]);
  const unverified = JSON.parse(formatTraceOtlp({ ...sample, callVerifications: [] })).resourceSpans[0].scopeSpans[0].spans;
  assert.equal(unverified[2].status.code, 0);
});

test('does not mark verified execution as success before an outcome is known', () => {
  for (const status of ['join_pending', 'running', 'unknown']) {
    const trace = { ...sample, callVerifications: [{ ...sample.callVerifications[0], kind: 'command', verified: true, status, exit_code: null }] };
    const spans = JSON.parse(formatTraceOtlp(trace)).resourceSpans[0].scopeSpans[0].spans;
    assert.equal(spans.find((span) => span.name === 'execute_tool bash').status.code, 0, status);
  }
  for (const [kind, status, exit_code, expected] of [['command', 'completed', 0, 1], ['command', 'failed', 1, 2], ['file', 'completed', null, 1]]) {
    const trace = { ...sample, callVerifications: [{ ...sample.callVerifications[0], kind, status, exit_code }] };
    const spans = JSON.parse(formatTraceOtlp(trace)).resourceSpans[0].scopeSpans[0].spans;
    assert.equal(spans.find((span) => span.name === 'execute_tool bash').status.code, expected);
  }
});

test('carries the GenAI conventions and cost on model spans, without faking response.model', () => {
  const [request] = JSON.parse(formatTraceOtlp(sample)).resourceSpans[0].scopeSpans[0].spans.slice(1);
  const attribute = (key) => request.attributes.find((a) => a.key === key)?.value;
  assert.deepEqual(attribute('gen_ai.operation.name'), { stringValue: 'chat' });
  assert.deepEqual(attribute('gen_ai.system'), { stringValue: 'anthropic' });
  assert.deepEqual(attribute('gen_ai.request.model'), { stringValue: 'test-model' });
  assert.equal(attribute('gen_ai.response.model'), undefined);
  assert.deepEqual(attribute('gen_ai.usage.input_tokens'), { intValue: '12' });
  assert.deepEqual(attribute('gen_ai.usage.output_tokens'), { intValue: '4' });
  assert.deepEqual(attribute('raytrace.cost.usd'), { doubleValue: 0.025 });
  assert.deepEqual(request.attributes.find((a) => a.key === 'raytrace.trace.id')?.value, { stringValue: 'turn-1' });
  const withRespModel = JSON.parse(formatTraceOtlp({ ...sample, requests: [{ ...sample.requests[0], response_model: 'test-model-actual' }] })).resourceSpans[0].scopeSpans[0].spans[1];
  assert.deepEqual(withRespModel.attributes.find((a) => a.key === 'gen_ai.response.model')?.value, { stringValue: 'test-model-actual' });
});

test('writes OTLP to a file and to stdout through the CLI, with no endpoint set', () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-otlp-cli-'));
  const env = { ...process.env, RAYTRACE_HOME: dir, RAYTRACE_NO_UPDATE_CHECK: '1' };
  delete env.RAYTRACE_OTLP_ENDPOINT;
  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const run = (args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', env });
  try {
    // Seeded through a server, so the export reads a real database.
    const writer = openEvidenceStore(join(dir, 'evidence.db'));
    writer.recordExchange({ event_type: 'model.exchange', span_id: 'ex_otlp_cli', trace_id: 'turn_otlp_cli', session_id: 'sess_otlp_cli',
      session_started_at: '2026-01-01T00:00:00Z', provider: 'openai', route: '/v1/responses', method: 'POST',
      timestamp: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:00:01Z',
      request: { payload: { model: 'gpt-fixture', input: [{ role: 'user', content: 'list files' }] } },
      response: { status: 200, payload: { model: 'served-model', status: 'completed', output: [{ type: 'function_call', call_id: 'call_cli', name: 'bash', arguments: '{}' }] } } });
    const turnId = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('ex_otlp_cli').turn_id;
    writer.close();
    const stdoutRun = run(['export', turnId, '--format', 'otlp']);
    assert.equal(stdoutRun.status, 0, stdoutRun.stderr);
    const spans = JSON.parse(stdoutRun.stdout).resourceSpans[0].scopeSpans[0].spans;
    assert.equal(spans[0].kind, 2);
    const model = spans.find(span => span.name.startsWith('chat '));
    assert.equal(model.attributes.find(a => a.key === 'gen_ai.request.model')?.value.stringValue, 'gpt-fixture');
    assert.equal(model.attributes.find(a => a.key === 'gen_ai.response.model')?.value.stringValue, 'served-model');
    assert.ok(spans.some((span) => span.name === 'execute_tool bash'));
    const out = join(dir, 'session.otlp.json');
    const fileRun = run(['export', turnId, '--format', 'otlp', '--output', out]);
    assert.equal(fileRun.status, 0, fileRun.stderr);
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).resourceSpans[0].scopeSpans[0].spans.length, spans.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the live export posts the real payload to a receiver and reports a bad one', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-otlp-live-'));
  const received = [];
  let failNext = false;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ method: req.method, path: req.url, type: req.headers['content-type'], body });
      if (failNext) { res.writeHead(500); return res.end('{}'); }
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const writer = openEvidenceStore(join(dir, 'evidence.db'));
  writer.recordExchange({ event_type: 'model.exchange', span_id: 'ex_live', trace_id: 'turn_live', session_id: 'sess_live',
    session_started_at: '2026-01-01T00:00:00Z', provider: 'anthropic', route: '/v1/messages', method: 'POST',
    timestamp: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:00:01Z',
    request: { payload: { model: 'claude-fixture', input: [{ role: 'user', content: 'ship it' }] } },
    response: { status: 200, payload: { status: 'completed', output: [{ type: 'message', content: 'done' }] } } });
  const turnId = writer.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('ex_live').turn_id;
  writer.close();
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const hints = [];
  // exportCommand reads the shared evidence database and the documented variable;
  // this test owns both while it runs.
  const previousHome = process.env.RAYTRACE_HOME;
  process.env.RAYTRACE_HOME = dir;
  process.env.RAYTRACE_OTLP_ENDPOINT = endpoint;
  try {
    const content = await exportCommand(turnId, { format: 'otlp' }, { hint: (line) => hints.push(line), log: () => {} });
    assert.equal(received.length, 1);
    // A bare endpoint gets /v1/traces, as the OTLP/HTTP spec says.
    assert.equal(received[0].path, '/v1/traces');
    assert.equal(received[0].method, 'POST');
    assert.equal(received[0].type, 'application/json');
    // It posted the export itself, not a summary of it.
    assert.deepEqual(JSON.parse(received[0].body), JSON.parse(content));
    assert.doesNotMatch(received[0].body, /gen_ai\.response\.model/);
    assert.match(hints.join('\n'), /Sent to OTLP endpoint/);
    // Nothing in the payload or the message leaks the token that names the sandbox.
    assert.doesNotMatch(received[0].body, /Bearer|api-token/);
    failNext = true;
    await assert.rejects(exportCommand(turnId, { format: 'otlp' }, { hint: () => {}, log: () => {} }), /returned HTTP 500/);
  } finally {
    delete process.env.RAYTRACE_OTLP_ENDPOINT;
    if (previousHome === undefined) delete process.env.RAYTRACE_HOME;
    else process.env.RAYTRACE_HOME = previousHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exports an observed connection as a child span of the call that opened it', () => {
  const trace = { ...sample, callVerifications: [{ ...sample.callVerifications[0], activity: [
    { kind: 'network', subject: 'api.example.com:443', host: 'api.example.com', port: 443, ip: '93.184.216.34', effect: 'allow', timestamp: '2026-01-01T00:00:02Z' },
    { kind: 'network', subject: '169.254.169.254:80', ip: '169.254.169.254', port: 80, effect: 'deny', timestamp: '2026-01-01T00:00:02Z' },
  ] }] };
  const spans = JSON.parse(formatTraceOtlp(trace)).resourceSpans[0].scopeSpans[0].spans;
  const tool = spans.find((s) => s.name === 'execute_tool bash');
  const connections = spans.filter((s) => s.name.startsWith('connect '));
  assert.deepEqual(connections.map((s) => s.name), ['connect api.example.com:443', 'connect 169.254.169.254:80']);
  assert.ok(connections.every((s) => s.parentSpanId === tool.spanId && s.kind === 3));
  const attribute = (span, key) => span.attributes.find((a) => a.key === key)?.value;
  assert.deepEqual(attribute(connections[0], 'server.address'), { stringValue: 'api.example.com' });
  assert.deepEqual(attribute(connections[0], 'server.port'), { intValue: '443' });
  assert.deepEqual(attribute(connections[0], 'network.peer.address'), { stringValue: '93.184.216.34' });
  // A refused connection is an error (2); an allowed one stays unset (0).
  assert.deepEqual(connections.map((s) => s.status.code), [0, 2]);
});

test('exports recorded activity times instead of the tool call time', () => {
  const recordedAt = Date.parse('2026-01-01T00:00:09Z');
  const trace = { ...sample, callVerifications: [{ ...sample.callVerifications[0], activity: [
    { kind: 'network', subject: 'example.test:443', host: 'example.test', port: 443, at: recordedAt },
  ] }] };
  const spans = JSON.parse(formatTraceOtlp(trace)).resourceSpans[0].scopeSpans[0].spans;
  const tool = spans.find((span) => span.name === 'execute_tool bash');
  const event = tool.events.find((entry) => entry.name === 'runtime.network');
  const connection = spans.find((span) => span.name === 'connect example.test:443');
  const expected = String(BigInt(recordedAt) * 1000000n);
  assert.equal(event.timeUnixNano, expected);
  assert.equal(connection.startTimeUnixNano, expected);
  assert.equal(connection.endTimeUnixNano, expected);
});

test('repeated connections to the same destination have distinct stable span IDs', () => {
  const activity = [1, 2].map((port) => ({ kind: 'network', subject: 'example.test:443', host: 'example.test', port: 443, ip: `192.0.2.${port}` }));
  const trace = { ...sample, callVerifications: [{ ...sample.callVerifications[0], activity }] };
  const exportSpans = () => JSON.parse(formatTraceOtlp(trace)).resourceSpans[0].scopeSpans[0].spans;
  const spans = exportSpans();
  const tool = spans.find((entry) => entry.name === 'execute_tool bash');
  const connections = spans.filter((entry) => entry.name === 'connect example.test:443');
  assert.equal(connections.length, 2);
  assert.notEqual(connections[0].spanId, connections[1].spanId);
  assert.ok(connections.every((entry) => entry.parentSpanId === tool.spanId));
  assert.deepEqual(exportSpans(), spans);
});

test('a listening socket is runtime evidence, not an outbound client span', async (t) => {
  const { readTraces } = await import('../proxy/trace-view.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'otlp-listen-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const session = 'rtp-' + 'a'.repeat(32);
  const at = '2026-01-01T00:00:00Z';
  store.recordExchange({
    event_type: 'model.exchange', span_id: 'ex', trace_id: 'turn', session_id: session,
    session_started_at: at, timestamp: at, completed_at: at, provider: 'openai', route: '/v1/responses', method: 'POST',
    request: { payload: { model: 'fixture', input: [{ role: 'user', content: 'start a server' }] } },
    response: { status: 200, payload: { output: [{ type: 'function_call', call_id: 'server', name: 'bash', arguments: '{}' }] } },
  });
  store.recordActivityFacts({ containerId: 'c'.repeat(64), projectId: session, facts: [
    { id: 1, fact_id: 'local', kind: 'network', call_id: 'server', effect: 'listen', ip: '127.0.0.1', port: 8080 },
    { id: 2, fact_id: 'remote', kind: 'network', call_id: 'server', effect: 'connect', ip: '192.0.2.1', port: 443, outcomes: { connected: 1 } },
    { id: 3, fact_id: 'refused', kind: 'network', call_id: 'server', effect: 'connect', ip: '192.0.2.2', port: 443, outcomes: { refused_by_policy: 1 } },
  ] });
  const [trace] = await readTraces(store, { includeActivity: true, includeHistory: true });
  const spans = JSON.parse(formatTraceOtlp(trace)).resourceSpans[0].scopeSpans[0].spans;
  const tool = spans.find(s => s.name === 'execute_tool bash');
  assert.equal(tool.events.filter(e => e.name === 'runtime.network').length, 3);
  assert.deepEqual(spans.filter(s => s.name.startsWith('connect ')).map(s => s.name).sort(), ['connect 192.0.2.1:443', 'connect 192.0.2.2:443']);
  assert.equal(spans.find(s => s.name === 'connect 192.0.2.1:443').status.code, 0);
  assert.equal(spans.find(s => s.name === 'connect 192.0.2.2:443').status.code, 2);
});
