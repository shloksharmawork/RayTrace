import test from 'node:test';
import assert from 'node:assert/strict';
import { failureSignature, normalizeErrorLine } from './failure-signature.mjs';

test('failure normalization removes quantities while preserving their units', () => {
  for (const unit of ['ms', 's', 'sec', 'seconds', 'bytes', 'kb', 'mb', 'gb']) {
    assert.equal(normalizeErrorLine(`Limit exceeded: 12.5 ${unit}`), `limit exceeded: <n>${unit}`);
  }
  const signature = text => failureSignature({ errorText: `Limit exceeded: ${text}` }).signature;
  assert.equal(signature('10 ms'), signature('250 ms'));
  assert.notEqual(signature('10 ms'), signature('10 bytes'));
});

test('failure normalization collapses Windows paths, temp dirs, (line,col), and pid: N', () => {
  const a = failureSignature({ errorText: 'Error: ENOENT open C:\\Users\\alice\\proj\\src\\index.js', exitCode: 1, toolName: 'Bash' });
  const b = failureSignature({ errorText: 'Error: ENOENT open D:\\work\\bob\\index.js', exitCode: 1, toolName: 'Bash' });
  const c = failureSignature({ errorText: 'Error: ENOENT open /Users/alice/proj/src/index.js', exitCode: 1, toolName: 'Bash' });
  assert.equal(a.signature, b.signature);
  assert.equal(a.signature, c.signature);

  const t1 = failureSignature({ errorText: 'Error: EACCES /tmp/tmp_abc123', exitCode: 1, toolName: 'Bash' });
  const t2 = failureSignature({ errorText: 'Error: EACCES /tmp/tmp_xyz999', exitCode: 1, toolName: 'Bash' });
  assert.equal(t1.signature, t2.signature);

  assert.equal(normalizeErrorLine('src/app.ts(12,34): error TS2304 (pid: 4821)'), 'src/app.ts(<n>,<n>): error ts2304 (pid=<n>)');

  const e1 = failureSignature({ errorText: 'AssertionError: expected (1,2) got (3,4)', exitCode: 1, toolName: 'Bash' });
  const e2 = failureSignature({ errorText: 'AssertionError: expected (9,9) got (7,7)', exitCode: 1, toolName: 'Bash' });
  assert.notEqual(e1.signature, e2.signature);

  const m1 = failureSignature({ errorText: 'AssertionError: calc.add(1,2) returned wrong value', exitCode: 1, toolName: 'Bash' });
  const m2 = failureSignature({ errorText: 'AssertionError: calc.add(9,9) returned wrong value', exitCode: 1, toolName: 'Bash' });
  assert.notEqual(m1.signature, m2.signature);
});
