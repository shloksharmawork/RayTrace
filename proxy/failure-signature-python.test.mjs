import test from 'node:test';
import assert from 'node:assert/strict';
import { failureSignature, normalizeErrorLine } from './failure-signature.mjs';

const traceback = (frames, exception) => [
  'Traceback (most recent call last):',
  ...frames.flatMap(([file, line, fn, code]) => [`  File "${file}", line ${line}, in ${fn}`, `    ${code}`]),
  exception,
].join('\n');

const zeroDivision = traceback([['/work/app/main.py', 12, '<module>', 'print(total / count)']], 'ZeroDivisionError: division by zero');
const keyError = traceback([['/work/app/main.py', 40, '<module>', "print(user['name'])"]], "KeyError: 'name'");

test('a Python traceback is signed by its exception, not by the header every traceback shares', () => {
  assert.equal(normalizeErrorLine(zeroDivision), 'zerodivisionerror: division by zero');
  assert.equal(normalizeErrorLine(keyError), "keyerror: 'name'");
  const a = failureSignature({ errorText: zeroDivision, exitCode: 1, toolName: 'Bash' });
  const b = failureSignature({ errorText: keyError, exitCode: 1, toolName: 'Bash' });
  assert.notEqual(a.signature, b.signature);
  assert.equal(a.label, 'exit 1 · zerodivisionerror: division by zero');
});

test('the same Python exception from different files and lines still forms one cluster', () => {
  const other = traceback([
    ['/home/runner/app/cli.py', 7, '<module>', 'main()'],
    ['/home/runner/app/stats.py', 88, 'mean', 'return total / count'],
  ], 'ZeroDivisionError: division by zero');
  assert.equal(
    failureSignature({ errorText: zeroDivision, exitCode: 1, toolName: 'Bash' }).signature,
    failureSignature({ errorText: other, exitCode: 1, toolName: 'Bash' }).signature,
  );
});

test('a chained traceback is signed by the exception that was raised last', () => {
  const chained = [
    traceback([['/work/app/config.py', 3, 'load', "return env['DB_URL']"]], "KeyError: 'DB_URL'"),
    '',
    'During handling of the above exception, another exception occurred:',
    '',
    traceback([['/work/app/main.py', 9, '<module>', 'load()']], 'RuntimeError: DB_URL is not set'),
  ].join('\n');
  assert.equal(normalizeErrorLine(chained), 'runtimeerror: db_url is not set');

  const caused = chained.replace('During handling of the above exception, another exception occurred:', 'The above exception was the direct cause of the following exception:');
  assert.equal(normalizeErrorLine(caused), 'runtimeerror: db_url is not set');
});

test('two unrelated tracebacks keep the first one, like any other failure output', () => {
  assert.equal(normalizeErrorLine(`${zeroDivision}\n${keyError}`), 'zerodivisionerror: division by zero');
});

test('a traceback under the runner header, indented, or with CRLF line ends is still read', () => {
  const runner = `Process exited with code 1\nWall time: 0.4 seconds\nOutput:\n${keyError}`;
  assert.equal(normalizeErrorLine(runner), "keyerror: 'name'");

  const indented = keyError.split('\n').map((line) => `    ${line}`).join('\n');
  assert.equal(normalizeErrorLine(indented), "keyerror: 'name'");

  assert.equal(normalizeErrorLine(keyError.replace(/\n/g, '\r\n')), "keyerror: 'name'");
});

test('a SyntaxError traceback names the syntax error', () => {
  const syntax = [
    'Traceback (most recent call last):',
    '  File "/work/app/main.py", line 1',
    '    print(',
    '         ^',
    "SyntaxError: '(' was never closed",
  ].join('\n');
  assert.equal(normalizeErrorLine(syntax), "syntaxerror: '(' was never closed");
});

test('a traceback cut off before its exception falls back to the first error line', () => {
  const cut = 'Traceback (most recent call last):\n  File "/work/app/main.py", line 12, in <module>\n    print(total / count)';
  assert.equal(normalizeErrorLine(cut), 'traceback (most recent call last):');
});

test('output with no traceback is signed exactly as before', () => {
  assert.equal(
    normalizeErrorLine("Error: ENOENT: no such file or directory, open '/work/a/src/x.js'"),
    "error: enoent: no such file or directory, open '<dir>/x.js'",
  );
  assert.equal(normalizeErrorLine('Process exited with code 2\nOutput:\nnpm error code E404'), 'npm error code e404');
});
