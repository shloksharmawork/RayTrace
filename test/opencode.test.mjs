import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENTS } from '../src/agents.mjs';
import { normalizeOpenCodeExchange } from '../proxy/opencode-adapter.mjs';
import { callCategory } from '../proxy/call-category.mjs';
import { extractToolFileTargets } from '../src/file-policy.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { providerConfig, routeRequest } from '../proxy/providers.mjs';
import { requestMetrics } from '../proxy/request-metrics.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { startSandboxBridge } from '../proxy/sandbox-bridge.mjs';
import { readToken } from '../proxy/local-token.mjs';

test('opencode is a sandbox agent and the image pins the version it installs', () => {
  assert.equal(AGENTS.opencode.command, 'opencode --auto');
  const pinned = JSON.parse(readFileSync(new URL('../worker/sandbox/agents.json', import.meta.url), 'utf8'));
  assert.match(pinned.opencode, /^\d+\.\d+\.\d+/);
  const dockerfile = readFileSync(new URL('../worker/sandbox/Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /ARG OPENCODE_VERSION=/);
  assert.match(dockerfile, /"@opencode\/cli@\$\{OPENCODE_VERSION\}"/);
  const mechanics = readFileSync(new URL('../worker/sandbox/core/mechanics.py', import.meta.url), 'utf8');
  assert.match(mechanics, /'opencode': \('OpenCode', 'opencode --auto'\)/);
  assert.match(mechanics, /\/etc\/opencode\/opencode\.json/);
  assert.match(mechanics, /\/raytace\/opencode\/\{token\}\/v1/);
  assert.match(mechanics, /OPENAI_API_KEY/);
  assert.match(mechanics, /ANTHROPIC_API_KEY/);
});

test('both of OpenCode\'s wire formats become function calls RayTrace can attribute', () => {
  // Kept under the names OpenCode sends, which the classifier and the file
  // policy already know: a trace names the call the way the agent did.
  assert.equal(callCategory('bash', '{"command":"npm test"}').category, 'test');
  assert.deepEqual(extractToolFileTargets('read', { file_path: '.env' }), [{ path: '.env', operation: 'read' }]);
  const chat = normalizeOpenCodeExchange({ span_id: 'ex_c', provider: 'openai', route: '/v1/chat/completions',
    request: { payload: { model: 'fixture', messages: [{ role: 'user', content: 'run tests' }] } },
    response: { status: 200, payload: { choices: [{ index: 0, message: { role: 'assistant', content: 'Running.',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"npm test"}' } }] } }] } } });
  assert.deepEqual(chat.response.payload.output, [
    { type: 'message', role: 'assistant', content: 'Running.' },
    { type: 'function_call', call_id: 'call_1', name: 'bash', arguments: '{"command":"npm test"}', status: 'completed' },
  ]);
  assert.equal(chat.request.payload.input.length, 1);
  const messages = normalizeOpenCodeExchange({ span_id: 'ex_a', provider: 'anthropic', route: '/v1/messages',
    request: { payload: { model: 'fixture', messages: [{ role: 'user', content: 'run tests' }] } },
    response: { status: 200, payload: { content: [{ type: 'text', text: 'Running.' },
      { type: 'tool_use', id: 'toolu_1', name: 'read', input: { file_path: 'a.ts' } }], usage: { input_tokens: 10, output_tokens: 4 } } } });
  assert.deepEqual(messages.response.payload.output.map((item) => [item.type, item.name]), [['message', undefined], ['function_call', 'read']]);
  assert.deepEqual(messages.metrics, { input: 10, output: 4, cost: null });
  // A streamed call is assembled from its deltas, so it is attributed like a whole one.
  const streamed = normalizeOpenCodeExchange({ span_id: 'ex_s', provider: 'anthropic', route: '/v1/messages', request: { payload: { messages: [] } },
    response: { status: 200, payload: { events: [
      { type: 'message_start', message: { model: 'fixture', usage: { input_tokens: 7 } } },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_9', name: 'bash', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"npm test"}' } },
      { type: 'message_delta', usage: { output_tokens: 3 } },
    ] } } });
  assert.equal(streamed.response.payload.output[0].arguments, '{"command":"npm test"}');
  assert.deepEqual(streamed.metrics, { input: 7, output: 3, cost: null });
  const other = { span_id: 'ex_o', response: { payload: { output: [{ type: 'function_call' }] } } };
  assert.equal(normalizeOpenCodeExchange(other), other);
});

test('the bridge relays OpenCode to the proxy and its calls reach the trace store', { timeout: 15000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-oc-')), store = openEvidenceStore(join(dir, 'evidence.db'));
  let mockProxy, bridge;
  t.after(async () => { await Promise.all([mockProxy, bridge].map((s) => new Promise((r) => (s ? s.close(r) : r())))); store.close(); rmSync(dir, { recursive: true, force: true }); });

  const sid = 'rtp-' + '4321abcd'.repeat(4), tok = 'tok_' + 'o'.repeat(44);
  writeFileSync(join(dir, 'sandboxes.json'), JSON.stringify({ [sid]: { name: 'obox', token: tok, created: '2026-12-09T00:00:00.000Z' } }));
  const bodies = [
    { id: 'msg_1', type: 'message', role: 'assistant', model: 'fixture-model', content: [{ type: 'tool_use', id: 'toolu_oc', name: 'bash', input: { command: 'npm test' } }], usage: { input_tokens: 120, output_tokens: 25 } },
    { id: 'msg_2', type: 'message', role: 'assistant', model: 'fixture-model', content: [{ type: 'text', text: 'All 10 tests passed.' }], usage: { input_tokens: 200, output_tokens: 12 } },
  ];
  let step = 0;
  const seen = [];
  mockProxy = createServer(async (req, res) => {
    const raw = Buffer.concat(await Array.fromAsync(req));
    // OpenCode fetches the provider's catalog before its first message.
    if (req.url === '/v1/models') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}');
    const routed = routeRequest(providerConfig(), req, raw);
    seen.push({ provider: routed.provider, traceId: req.headers['x-raytace-trace-id'], sessionId: req.headers['x-raytace-session-id'],
      startedAt: req.headers['x-raytace-session-started-at'] });
    const resp = bodies[step], idx = step++;
    const timestamp = `2026-12-09T00:00:0${idx * 2}.000Z`, completed_at = `2026-12-09T00:00:0${idx * 2 + 1}.000Z`;
    store.recordExchange({ session_id: sid, session_started_at: req.headers['x-raytace-session-started-at'], trace_id: 'turn_oc', span_id: `ex_oc_${idx}`,
      timestamp, completed_at, provider: routed.provider, route: req.url, method: req.method,
      request: { headers: routed.headers, payload: routed.payload }, response: { status: 200, payload: resp },
      metrics: requestMetrics({ timestamp, completed_at, provider: 'anthropic', response: { payload: resp } }) });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(resp));
  });
  await new Promise((r) => mockProxy.listen(0, '127.0.0.1', r));
  bridge = startSandboxBridge({ dataDir: dir, port: 0, ingest: async () => ({ status: 202, body: {} }), proxyUrl: () => `http://127.0.0.1:${mockProxy.address().port}` });
  await new Promise((r) => bridge.once('listening', r));

  const ask = (path, payload, token = tok) => fetch(`http://127.0.0.1:${bridge.address().port}/raytace/opencode/${token}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer sk-provider-test', 'x-raytace-session-id': 'spoofed' }, body: JSON.stringify(payload),
  });
  // The relay only forwards the four API paths, from the sandbox's own URL token.
  assert.equal((await ask('/v1/models/anything', {})).status, 403);
  assert.equal((await ask('/v1/messages', { model: 'fixture', messages: [{ role: 'user', content: 'hi' }] }, 'tok_' + 'x'.repeat(44))).status, 403);
  assert.equal((await ask('/v1/messages', { model: 'fixture-model', messages: [{ role: 'user', content: 'run tests' }] })).status, 200);
  // OpenCode's model catalog is fetched from the provider's baseURL itself.
  assert.equal((await ask('/v1', {})).status, 200);

  const started = store.recordProcessStart({ containerId: sid, projectId: sid, raw: { event_id: 1, pid: 43, ppid: 1, timestamp_ns: '1000', process_start_ns: '900', kind: 'exec_succeeded', exe: '/bin/sh', argv: ['sh', '-c', 'npm test'] } });
  store.attribute({ toolCallId: store.db.prepare('SELECT id FROM agent_tool_calls WHERE external_call_id=?').get('toolu_oc').id, eventId: started.eventId, method: 'marker', confidence: 'exact' });
  await ask('/v1/messages', { model: 'fixture-model', messages: [{ role: 'user', content: 'run tests' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_oc', name: 'bash', input: { command: 'npm test' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_oc', content: 'ok' }] }] });

  // What the proxy saw: the sandbox's own session, not the header the client sent.
  assert.deepEqual(seen.map((row) => [row.provider, row.sessionId, row.traceId]),
    [['anthropic', sid, undefined], ['anthropic', sid, undefined]]);
  assert.equal(seen[0].startedAt, '2026-12-09T00:00:00.000Z');
  const traces = await readTraces(store, { includeHistory: true });
  assert.equal(traces[0].model, 'fixture-model');
  assert.equal(traces[0].provider, 'anthropic');
  assert.equal(traces[0].answer, 'All 10 tests passed.');
  assert.equal(traces[0].callVerifications[0].name, 'bash');
  assert.equal(traces[0].callVerifications[0].category, 'test');
  assert.equal(traces[0].callVerifications[0].proposed, 'npm test');
  assert.equal(traces[0].callVerifications[0].pid, 43);
  const stored = JSON.stringify([...store.db.prepare('SELECT route, transport_json FROM agent_exchanges').all(),
    ...store.db.prepare('SELECT content FROM agent_payloads').all(), ...store.db.prepare('SELECT preview FROM agent_context_items').all()]);
  assert.equal(stored.includes(tok), false);
});

test('the real bridge -> real proxy -> mock upstream forwards the provider key and records the OpenCode trace', { timeout: 20000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'rt-oc-proxy-'));
  const sid = 'rtp-' + 'b'.repeat(32), sbToken = 'tok_' + 'b'.repeat(44), providerKey = 'sk-opencode-provider-test';
  writeFileSync(join(directory, 'sandboxes.json'), JSON.stringify({ [sid]: { token: sbToken, created: '2026-12-09T00:00:00.000Z' } }));
  const seenAuth = [];
  const upstream = createServer(async (req, res) => {
    seenAuth.push(req.headers.authorization || '');
    await Array.fromAsync(req);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ index: 0, message: {
      role: 'assistant', content: 'Running.', tool_calls: [{ id: 'call_oc', type: 'function', function: { name: 'bash', arguments: '{"command":"npm test"}' } }] } }] }));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'proxy/raytace-proxy.mjs'], {
    env: { ...process.env, RAYTACE_PORT: '0', RAYTACE_PROVIDER: 'native', RAYTACE_GVISOR_FORWARDER: '0', RAYTACE_DATA_DIR: directory,
      RAYTACE_OPENAI_UPSTREAM: `http://127.0.0.1:${upstream.address().port}` }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  const url = await new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => { const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/); if (match) resolve(match[0]); });
    child.on('exit', (code) => reject(new Error(`Proxy exited: ${code}`)));
  });
  const bridge = startSandboxBridge({ dataDir: directory, port: 0, ingest: async () => ({ status: 202, body: {} }), proxyUrl: url });
  await once(bridge, 'listening');
  t.after(async () => {
    bridge.closeAllConnections(); bridge.close(); upstream.closeAllConnections(); upstream.close();
    if (child.exitCode === null) child.kill(); await exited; rmSync(directory, { recursive: true, force: true });
  });
  const token = readToken(directory), post = (messages) => fetch(`http://127.0.0.1:${bridge.address().port}/raytace/opencode/${sbToken}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${providerKey}` }, body: JSON.stringify({ model: 'fixture-model', messages }),
  });
  assert.equal((await post([{ role: 'user', content: 'run the tests' }])).status, 200);
  await post([{ role: 'user', content: 'run the tests' }, { role: 'assistant', content: null, tool_calls: [{ id: 'call_oc', type: 'function', function: { name: 'bash', arguments: '{"command":"npm test"}' } }] },
    { role: 'tool', tool_call_id: 'call_oc', content: '10 tests passed' }]);
  assert.deepEqual(seenAuth, [`Bearer ${providerKey}`, `Bearer ${providerKey}`]);
  assert.equal(seenAuth.some((h) => h.includes(sbToken)), false);
  const { traces } = await (await fetch(`${url}/raytace/traces?scope=history`, { headers: { authorization: `Bearer ${token}` } })).json();
  const trace = traces[0];
  assert.equal(trace.sandboxId, sid);
  assert.equal(trace.model, 'fixture-model');
  assert.equal(trace.status, 'active');
  assert.ok(trace.events.some((event) => event.title === 'Tool call: bash'));
  assert.equal(trace.callVerifications[0].name, 'bash');
  assert.equal(trace.callVerifications[0].category, 'test');
  assert.equal(trace.callVerifications[0].proposed, 'npm test');
});

// A streamed tool call cut off by max_tokens (or an error event) ends with
// unfinished input JSON: it must neither drop the exchange nor break reads.
const cutOffStream = () => [
  { type: 'message_start', message: { id: 'msg_cut', model: 'claude-sonnet-4-5', usage: { input_tokens: 12 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Writing the file.' } },
  { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_cut', name: 'write', input: {} } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"filePath": "/workspace/a.txt", "content": "hel' } },
  { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 64 } },
  { type: 'message_stop' },
];
const cutOffRow = (spanId) => ({ event_type: 'model.exchange', span_id: spanId, trace_id: spanId, session_id: 'opencode-cut', session_started_at: '2026-12-09T10:00:00.000Z',
  provider: 'anthropic', route: '/v1/messages', method: 'POST', timestamp: '2026-12-09T10:00:01.000Z', completed_at: '2026-12-09T10:00:02.000Z',
  request: { payload: { model: 'claude-sonnet-4-5', system: 'You are OpenCode.', messages: [{ role: 'user', content: 'Write a.txt' }] } },
  response: { status: 200, payload: { events: cutOffStream() } } });

test('a Messages stream cut off mid tool input keeps the call with its arguments as they arrived', () => {
  const row = normalizeOpenCodeExchange(cutOffRow('cut-1'));
  const call = row.response.payload.output.find((item) => item.type === 'function_call');
  assert.equal(call.call_id, 'toolu_cut');
  assert.equal(call.name, 'write');
  assert.equal(call.arguments, '{"filePath": "/workspace/a.txt", "content": "hel');
  assert.deepEqual(row.response.payload.output[0], { type: 'message', role: 'assistant', content: 'Writing the file.' });
  // A complete stream is unchanged: its arguments are still normalized JSON.
  const whole = cutOffRow('cut-2');
  whole.response.payload.events[4] = { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"filePath": "/workspace/a.txt"}' } };
  assert.equal(normalizeOpenCodeExchange(whole).response.payload.output[1].arguments, '{"filePath":"/workspace/a.txt"}');
});

test('a cut-off Messages stream is recorded, and a store holding one still reads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-opencode-cut-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  try {
    store.recordExchange(cutOffRow('cut-3'));
    assert.deepEqual(store.db.prepare('SELECT id FROM agent_exchanges').all().map((r) => r.id), ['cut-3']);
    const traces = await readTraces(store, { includeHistory: true, limit: 0, evidence: true });
    assert.equal(traces.length, 1);
    assert.equal(traces[0].title, 'Write a.txt');
    assert.deepEqual(traces[0].callVerifications.map((call) => call.call_id), ['toolu_cut']);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('normalizeOpenCodeExchange preserves system instructions, cache/cost metrics, and incomplete/error stop statuses', () => {
  const anth = normalizeOpenCodeExchange({
    span_id: 'oc_max_1',
    provider: 'anthropic',
    route: '/v1/messages',
    timestamp: '2026-12-09T10:00:00.000Z',
    completed_at: '2026-12-09T10:00:02.000Z',
    request: {
      payload: {
        model: 'claude-sonnet-4-5',
        system: [{ type: 'text', text: 'Always verify tests first.' }],
        messages: [{ role: 'user', content: 'Inspect logs' }],
      },
    },
    response: {
      status: 200,
      payload: {
        id: 'msg_trunc',
        type: 'message',
        role: 'assistant',
        stop_reason: 'max_tokens',
        content: [{ type: 'text', text: 'Partial output...' }],
        usage: { input_tokens: 120, cache_read_input_tokens: 48000, output_tokens: 50 },
      },
    },
  });
  assert.equal(anth.request.payload.instructions, 'Always verify tests first.');
  assert.equal(anth.response.payload.status, 'incomplete');
  assert.equal(anth.response.payload.stop_reason, 'max_tokens');
  assert.equal(anth.metrics.input, 48120);
  assert.equal(anth.metrics.cacheRead, 48000);
  assert.ok(anth.metrics.cost > 0);

  const errStream = normalizeOpenCodeExchange({
    span_id: 'oc_err_stream',
    provider: 'anthropic',
    route: '/v1/messages',
    request: { payload: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] } },
    response: {
      status: 200,
      payload: {
        events: [
          { type: 'message_start', message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 10 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Half...' } },
          { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
        ],
      },
    },
  });
  assert.equal(errStream.response.payload.status, 'failed');

  const chatLen = normalizeOpenCodeExchange({
    span_id: 'oc_chat_len',
    provider: 'openai',
    route: '/v1/chat/completions',
    request: { payload: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] } },
    response: {
      status: 200,
      payload: { choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: 'Cut...' } }] },
    },
  });
  assert.equal(chatLen.response.payload.status, 'incomplete');
});

test('normalizeOpenCodeExchange normalizes streamed Anthropic exchanges carrying response.payload.events without messages', () => {
  const streamed = normalizeOpenCodeExchange({
    span_id: 'oc_stream_events_only',
    provider: 'anthropic',
    route: '/v1/messages',
    request: { payload: { model: 'claude-sonnet-4-5', input: [{ role: 'user', content: 'hi' }] } },
    response: {
      status: 200,
      payload: {
        events: [
          { type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 10 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'bash', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"npm test"}' } },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
        ],
      },
    },
  });
  assert.equal(streamed.response.payload.status, 'completed');
  assert.equal(streamed.response.payload.output[0].name, 'bash');
  assert.equal(streamed.response.payload.output[0].arguments, '{"command":"npm test"}');
  assert.deepEqual(streamed.request.payload.input, [{ role: 'user', content: 'hi' }]);
});
