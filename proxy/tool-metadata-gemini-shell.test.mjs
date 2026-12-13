import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toolResultFacts, toolResultStatus } from './tool-metadata.mjs';
import { reportedOutcome } from './search.mjs';
import { failureSignature } from './failure-signature.mjs';
import { openEvidenceStore } from './evidence-store.mjs';

// Gemini CLI's run_shell_command (packages/core/src/tools/shell.ts) answers
// with functionResponse.response = { output: llmContent }, where llmContent is
//   Output: <command output>
//   [Error: <message>]          when the command could not run (with Exit Code: 1)
//   [Exit Code: N]              only when N is not 0
//   [Signal: N] [Background PIDs: ...] [Process Group PGID: N]
// The Gemini adapter stores that as a function_call_output whose output is the
// JSON text. None of it was read: every result, failed or not, was "Result
// received", reported ok, with no exit code.
const gemini = (text) => ({ type: 'function_call_output', call_id: 'g', output: JSON.stringify({ output: text }) });
const TRACEBACK = "Traceback (most recent call last):\n  File \"app.py\", line 1, in <module>\n    import requests\nModuleNotFoundError: No module named 'requests'";

test('a non-zero Exit Code line makes a Gemini shell result Failed, with that exit code', () => {
  for (const [text, code] of [
    [`Output: ${TRACEBACK}\nExit Code: 1\nProcess Group PGID: 4242`, 1],
    ['Output: bash: line 1: pnpm: command not found\nExit Code: 127\nProcess Group PGID: 4243', 127],
    ['Output: (empty)\nExit Code: 2\nBackground PIDs: 77, 78\nProcess Group PGID: 4244', 2],
    ['Output: (empty)\r\nExit Code: 1\r\nProcess Group PGID: 4245\r\n', 1],
  ]) {
    const item = gemini(text);
    assert.equal(toolResultStatus(item), 'Failed', text);
    assert.equal(reportedOutcome(item), 'failed', text);
    const facts = toolResultFacts(item);
    assert.equal(facts.exitCode, code, text);
    assert.notEqual(facts.impliedSuccess, true, text);
  }
});

test('a command that could not start (Error with Exit Code 1) or was killed (Signal) is Failed', () => {
  // shellExecutionService.ts reports a spawn error as handleExit(1, null).
  const spawn = gemini('Output: (empty)\nError: spawn /bin/bash ENOENT\nExit Code: 1\nProcess Group PGID: 1');
  assert.equal(toolResultStatus(spawn), 'Failed');
  assert.equal(toolResultFacts(spawn).exitCode, 1);
  const killed = gemini('Output: (empty)\nSignal: 15\nProcess Group PGID: 1');
  assert.equal(toolResultStatus(killed), 'Failed');
  assert.equal(toolResultFacts(killed).exitCode, null);
  assert.notEqual(toolResultFacts(killed).impliedSuccess, true);
});

test('output that ends in an Error: line, with no Exit Code or Signal, is a command that worked', () => {
  // A `tail` or `grep` that exited 0 and printed a log line starting with "Error:".
  const item = gemini('Output: 12:00 retrying\nError: connection refused\nProcess Group PGID: 4242');
  assert.equal(toolResultStatus(item), 'Successful');
  assert.equal(reportedOutcome(item), 'ok');
  assert.equal(toolResultFacts(item).impliedSuccess, true);
  assert.equal(toolResultFacts(item).exitCode, null);
});

test('no Exit Code or Signal line is how Gemini CLI reports success', () => {
  const item = gemini('Output: app.py\nrequirements.txt\nProcess Group PGID: 4246');
  assert.equal(toolResultStatus(item), 'Successful');
  assert.equal(reportedOutcome(item), 'ok');
  assert.equal(toolResultFacts(item).impliedSuccess, true);
  assert.equal(toolResultFacts(item).exitCode, null);
});

test("only the runner's trailing lines are read, never the command output", () => {
  // The command printed lines that look like Gemini's own; its real trailer says it worked.
  const item = gemini('Output: Exit Code: 1\nError: nope\nProcess Group PGID: 1\nall good\nProcess Group PGID: 4247');
  assert.equal(toolResultStatus(item), 'Successful');
  assert.equal(toolResultFacts(item).exitCode, null);
});

test('results that are not a Gemini shell result keep their old status', () => {
  for (const output of [JSON.stringify({ output: 'Output: hello' }), JSON.stringify({ ok: true }), 'Output: x\nExit Code: 1', JSON.stringify({ output: 'Command is running in background. PID: 12' })]) {
    const item = { type: 'function_call_output', call_id: 'x', output };
    assert.equal(toolResultStatus(item), 'Result received', output);
    assert.equal(toolResultFacts(item).exitCode, null, output);
  }
});

test('a failed Gemini command is signed by its error, not by the Output: label or the trailer', () => {
  const py = failureSignature({ errorText: `Output: ${TRACEBACK}\nExit Code: 1\nProcess Group PGID: 1`, exitCode: 1, toolName: 'Bash' });
  assert.match(py.label, /modulenotfounderror: no module named 'requests'/);
  const npm = failureSignature({ errorText: 'Output: npm ERR! missing script: test\nExit Code: 1\nProcess Group PGID: 2', exitCode: 1, toolName: 'Bash' });
  assert.match(npm.label, /^exit 1 · npm err! missing script: test$/);
  const other = failureSignature({ errorText: 'Output: npm ERR! missing script: lint\nExit Code: 1\nProcess Group PGID: 3', exitCode: 1, toolName: 'Bash' });
  assert.notEqual(npm.signature, other.signature);
});

test('a recorded Gemini CLI turn: search finds the failures by outcome and exit code', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-gemini-shell-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const t0 = 1_797_000_000_000;
  const ex = (id, contents, parts, k) => ({
    event_type: 'model.exchange', span_id: id, trace_id: 'gemini', session_id: 'rtp-' + 'd'.repeat(32),
    session_started_at: new Date(t0).toISOString(), provider: 'gemini', route: '/v1beta/models/gemini-2.5-pro:generateContent', method: 'POST',
    timestamp: new Date(t0 + k * 1000).toISOString(), completed_at: new Date(t0 + k * 1000 + 300).toISOString(),
    request: { headers: {}, bytes: 1, sha256: `req${k}`, payload: { contents } },
    response: { status: 200, headers: {}, bytes: 1, sha256: `res${k}`, payload: { candidates: [{ content: { role: 'model', parts } }] } },
  });
  const runs = [
    ['python app.py', `Output: ${TRACEBACK}\nExit Code: 1\nProcess Group PGID: 4242`],
    ['pnpm test', 'Output: bash: line 1: pnpm: command not found\nExit Code: 127\nProcess Group PGID: 4243'],
    ['ls', 'Output: app.py\nProcess Group PGID: 4244'],
  ];
  const user = { role: 'user', parts: [{ text: 'Run the app and the tests.' }] };
  const callParts = runs.map(([command], i) => ({ functionCall: { id: `c${i}`, name: 'run_shell_command', args: { command } } }));
  const responseParts = runs.map(([, output], i) => ({ functionResponse: { id: `c${i}`, name: 'run_shell_command', response: { output } } }));
  store.recordExchange(ex('e1', [user], callParts, 1));
  store.recordExchange(ex('e2', [user, { role: 'model', parts: callParts }, { role: 'user', parts: responseParts }], [{ text: 'Done.' }], 2));

  const failed = store.search({ q: 'kind:call failed' });
  assert.equal(failed.total, 2);
  assert.deepEqual(failed.hits.map((hit) => hit.exit_code).sort((a, b) => a - b), [1, 127]);
  assert.equal(store.search({ q: 'exit:127' }).total, 1);
  assert.equal(store.search({ q: 'kind:call outcome:ok' }).total, 1);
});
