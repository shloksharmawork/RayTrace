import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toolResultFacts, toolResultStatus } from './tool-metadata.mjs';
import { reportedOutcome } from './search.mjs';
import { openEvidenceStore } from './evidence-store.mjs';

// OpenCode's shell tool (packages/core/src/tool/plugin/shell.ts and
// shell/result.ts) sends the model the command's output as one text part and,
// when the command failed, its own notice as a second part: `Exit code: N`,
// `Exit code: 143 (SIGTERM)`, `Exit code: unknown`, or a timeout line followed
// by `Exit code: N`. A command that printed nothing and exited 0 is the single
// text `(no output, exit code 0)`. None of that was read: every OpenCode shell
// result was "Result received", reported ok, with no exit code.
const T = (text) => ({ type: 'text', text });
const result = (content) => ({ type: 'tool_result', tool_use_id: 'toolu_oc', content });
const TRACEBACK = "Traceback (most recent call last):\n  File \"app.py\", line 1, in <module>\n    import requests\nModuleNotFoundError: No module named 'requests'";

test("OpenCode's Exit code part makes the result Failed, with that exit code", () => {
  for (const [content, code] of [
    [[T(TRACEBACK), T('Exit code: 1')], 1],
    [[T('/bin/sh: 1: pnpm: not found'), T('Exit code: 127')], 127],
    [[T('(no output)'), T('Exit code: 2')], 2],
    [[T('partial output'), T('Exit code: 143 (SIGTERM)')], 143],
    [[T('x'), T("Command timed out after 2 seconds. If it needs longer and isn't waiting for input, rerun with a larger timeout.\nExit code: 143 (SIGTERM)")], 143],
  ]) {
    const item = result(content);
    assert.equal(toolResultStatus(item), 'Failed', content.at(-1).text);
    assert.equal(reportedOutcome(item), 'failed', content.at(-1).text);
    const facts = toolResultFacts(item);
    assert.equal(facts.exitCode, code, content.at(-1).text);
    assert.notEqual(facts.impliedSuccess, true, content.at(-1).text);
  }
});

test('Exit code: unknown is a failure without an exit code', () => {
  const item = result([T('(no output)'), T('Exit code: unknown')]);
  assert.equal(toolResultStatus(item), 'Failed');
  assert.equal(toolResultFacts(item).exitCode, null);
});

test('(no output, exit code 0) is a success with exit code 0', () => {
  const item = result('(no output, exit code 0)');
  assert.equal(toolResultStatus(item), 'Successful');
  assert.equal(reportedOutcome(item), 'ok');
  assert.equal(toolResultFacts(item).exitCode, 0);
});

test("only a separate last part is read, never the command's own output", () => {
  for (const content of [
    'stuff\n\nExit code: 1', // the output itself ends with the line
    [T('stuff\nExit code: 1')], // one part only
    [T('a'), T('build log\nExit code: 1')], // the last part is more than the notice
    [T('Exit code: 1'), T('done')],
    [T('a'), { type: 'image', source: {} }],
  ]) {
    const item = result(content);
    assert.equal(toolResultStatus(item), 'Result received', JSON.stringify(content));
    assert.equal(toolResultFacts(item).exitCode, null, JSON.stringify(content));
  }
});

test('a recorded OpenCode turn: search finds the failures by outcome and exit code', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-opencode-shell-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const t0 = 1_797_000_000_000;
  const ex = (id, messages, content, k) => ({
    event_type: 'model.exchange', span_id: id, trace_id: 'opencode', session_id: 'rtp-' + 'f'.repeat(32),
    session_started_at: new Date(t0).toISOString(), provider: 'anthropic', route: '/v1/messages', method: 'POST',
    timestamp: new Date(t0 + k * 1000).toISOString(), completed_at: new Date(t0 + k * 1000 + 300).toISOString(),
    request: { headers: {}, bytes: 1, sha256: `req${k}`, payload: { model: 'fixture-model', messages } },
    response: { status: 200, headers: {}, bytes: 1, sha256: `res${k}`, payload: { type: 'message', role: 'assistant', content, stop_reason: k === 1 ? 'tool_use' : 'end_turn' } },
  });
  const runs = [
    ['python app.py', [T(TRACEBACK), T('Exit code: 1')]],
    ['pnpm test', [T('/bin/sh: 1: pnpm: not found'), T('Exit code: 127')]],
    ['ls', 'app.py\nrequirements.txt'],
  ];
  const user = { role: 'user', content: 'Run the app and the tests.' };
  const uses = runs.map(([command], i) => ({ type: 'tool_use', id: `toolu_${i}`, name: 'shell', input: { command } }));
  const results = runs.map(([, content], i) => ({ type: 'tool_result', tool_use_id: `toolu_${i}`, content }));
  store.recordExchange(ex('e1', [user], uses, 1));
  store.recordExchange(ex('e2', [user, { role: 'assistant', content: uses }, { role: 'user', content: results }], [T('Done.')], 2));

  const failed = store.search({ q: 'kind:call failed' });
  assert.equal(failed.total, 2);
  assert.deepEqual(failed.hits.map((hit) => hit.exit_code).sort((a, b) => a - b), [1, 127]);
  assert.match(failed.hits.find((hit) => hit.exit_code === 1).signature_label, /modulenotfounderror/);
  assert.equal(store.search({ q: 'exit:127' }).total, 1);
  assert.equal(store.search({ q: 'kind:call outcome:ok' }).total, 1);
});
