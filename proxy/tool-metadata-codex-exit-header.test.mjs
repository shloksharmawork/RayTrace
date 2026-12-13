import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toolResultFacts, toolResultStatus } from './tool-metadata.mjs';
import { reportedOutcome } from './search.mjs';
import { failureSignature } from './failure-signature.mjs';
import { openEvidenceStore } from './evidence-store.mjs';

// Codex's shell and apply_patch tools send the model their result in this
// shape (codex-rs core/src/tools/mod.rs, format_exec_output_for_model):
//   Exit code: N / Wall time: X seconds / [Total output lines: N] / Output: / ...
// RayTrace only knew unified exec's header (`Wall time:` first, then
// `Process exited with code N`), so every one of these results, failed or
// not, was "Result received": reported ok, with no exit code.
const codex = (exit, body, { seconds = '0.4', total = null, type = 'function_call_output' } = {}) => ({
  type, call_id: `call_${exit}`,
  output: [`Exit code: ${exit}`, `Wall time: ${seconds} seconds`, ...(total == null ? [] : [`Total output lines: ${total}`]), 'Output:', body].join('\n'),
});

const MODULE_ERR = "Traceback (most recent call last):\n  File \"app.py\", line 3, in <module>\n    import requests\nModuleNotFoundError: No module named 'requests'";

test('a failed command in the Exit code header form is Failed, with its exit code and wall time', () => {
  for (const [item, exitCode, wallMs] of [
    [codex(1, MODULE_ERR), 1, 400],
    [codex(127, 'bash: line 1: pnpm: command not found', { seconds: '0' }), 127, 0],
    [codex(2, 'error: unexpected argument', { type: 'custom_tool_call_output' }), 2, 400],
    [codex(-1, 'killed', { seconds: '10.0' }), -1, 10000],
  ]) {
    assert.equal(toolResultStatus(item), 'Failed', item.output);
    assert.equal(reportedOutcome(item), 'failed', item.output);
    const facts = toolResultFacts(item);
    assert.equal(facts.exitCode, exitCode);
    assert.equal(facts.wallMs, wallMs);
    assert.notEqual(facts.impliedSuccess, true);
  }
});

test('exit code 0 in the Exit code header form is Successful, also with a Total output lines line', () => {
  for (const item of [codex(0, 'ok'), codex(0, 'line\n'.repeat(5), { total: 900, seconds: '1.2' })]) {
    assert.equal(toolResultStatus(item), 'Successful');
    assert.equal(reportedOutcome(item), 'ok');
    assert.equal(toolResultFacts(item).exitCode, 0);
  }
});

test('only the runner header is read, never the command output below Output:', () => {
  // The command printed its own "Exit code: 0"; the runner said 3.
  const item = codex(3, 'Exit code: 0\nWall time: 0 seconds\nall good');
  assert.equal(toolResultStatus(item), 'Failed');
  assert.equal(toolResultFacts(item).exitCode, 3);
  // Unified exec's own header still wins over output that looks like the other form.
  const unified = { type: 'function_call_output', call_id: 'u', output: 'Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nExit code: 1' };
  assert.equal(toolResultStatus(unified), 'Successful');
  assert.equal(toolResultFacts(unified).exitCode, 0);
});

test('text that is not a runner header keeps its old status', () => {
  for (const output of ['Exit code: 1', 'Exit code: 1\nsomething else', 'see Exit code: 1\nWall time: 2 seconds\nOutput:\n']) {
    const item = { type: 'function_call_output', call_id: 'x', output };
    assert.equal(toolResultStatus(item), 'Result received', output);
    assert.equal(toolResultFacts(item).exitCode, null, output);
  }
});

test('failures in this form are signed by their error, not by the Exit code header', () => {
  const a = failureSignature({ errorText: codex(127, 'bash: line 1: pnpm: command not found').output, exitCode: 127, toolName: 'exec_command' });
  const b = failureSignature({ errorText: codex(127, 'bash: line 1: yarn: command not found').output, exitCode: 127, toolName: 'exec_command' });
  assert.doesNotMatch(a.label, /exit code: 127/);
  assert.match(a.label, /pnpm: command not found/);
  assert.notEqual(a.signature, b.signature);
  const counted = failureSignature({ errorText: codex(1, 'npm ERR! missing script: test', { total: 400 }).output, exitCode: 1, toolName: 'exec_command' });
  assert.match(counted.label, /npm err! missing script: test/);
});

test('search finds a failed Codex command in this form by outcome, exit code and signature', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-codex-exit-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const t0 = 1_797_000_000_000;
  const ex = (id, input, output, k) => ({
    event_type: 'model.exchange', span_id: id, trace_id: 'codex', session_id: 'rtp-' + 'c'.repeat(32),
    session_started_at: new Date(t0).toISOString(), provider: 'openai', route: '/v1/responses', method: 'POST',
    timestamp: new Date(t0 + k * 1000).toISOString(), completed_at: new Date(t0 + k * 1000 + 300).toISOString(),
    request: { headers: {}, bytes: 1, sha256: `req${k}`, payload: { model: 'gpt-5-codex', input } },
    response: { status: 200, headers: {}, bytes: 1, sha256: `res${k}`, payload: { output } },
  });
  const prompt = { role: 'user', type: 'message', content: 'Run the app and the tests.' };
  const calls = [
    { type: 'function_call', call_id: 'call_1', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'python app.py'] }) },
    { type: 'function_call', call_id: 'call_0', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'ls'] }) },
  ];
  const results = [codex(1, MODULE_ERR), codex(0, 'app.py')];
  store.recordExchange(ex('e1', [prompt], calls, 1));
  store.recordExchange(ex('e2', [prompt, ...calls, ...results], [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }], 2));

  const failed = store.search({ q: 'kind:call failed' });
  assert.equal(failed.total, 1);
  assert.equal(failed.hits[0].exit_code, 1);
  assert.equal(store.search({ q: 'exit:>=1' }).total, 1);
  assert.equal(store.search({ q: 'kind:call exit:0' }).total, 1);
  assert.equal(store.search({ q: 'kind:call outcome:ok' }).total, 1);
});
