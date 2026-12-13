// A rule scoped with `operations:` used to skip every shell target.
//
// A command's extracted targets carry `operation: 'access'` -- the extractor
// reads paths out of the line and cannot say whether `cat f` reads f or
// `rm f` deletes it. `access` is in the policy's vocabulary, so
// `operations: [read, write, delete, execute]` did not include it, and the
// rule was skipped: a denied path fell through to the allow underneath it and
// the report came back clean.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateCallFileViolations,
  evaluateFileAccess,
  extractCommandTargets,
  parseFilePolicy,
} from '../src/file-policy.mjs';

const policy = (text) => parseFilePolicy(text);
const opts = { workspaceRoot: '/workspace' };

const scopedDeny = policy(`
version: 1
use_defaults: false
rules:
  - pattern: "secrets/**"
    action: deny
    operations: [read, write, delete, execute]
  - pattern: "**"
    action: allow
`);

test('a shell target of a denied path is denied even though it is only an access', () => {
  assert.deepEqual(extractCommandTargets('cat secrets/key').map((t) => [t.path, t.operation]),
    [['secrets/key', 'access']]);
  assert.equal(evaluateFileAccess(scopedDeny, 'secrets/key', { ...opts, operation: 'access' }).action, 'deny');
});

test('narrowing a deny to read still covers the shell case, and reports the read', () => {
  // `ops: [read]` is the narrowest a working deny can be: the only thing an
  // `access` is allowed to widen into is a read, because a deny errs towards
  // blocking. The decision reports the operation the policy named.
  const readOnly = policy('rules:\n  - pattern: "secrets/**"\n    action: deny\n    operations: [read]\n');
  const decision = evaluateFileAccess(readOnly, 'secrets/key', { ...opts, operation: 'access' });
  assert.equal(decision.action, 'deny');
  assert.equal(decision.operation, 'read');
});

test('an execute-only deny does not pretend running a script reads it', () => {
  // `./scripts/x.sh` executes the file; it does not read it as a read the
  // policy could have narrowed. Widening here would deny a path the policy
  // said nothing about.
  const execOnly = policy(`
rules:
  - pattern: "scripts/**"
    action: deny
    operations: [execute]
  - pattern: "**"
    action: allow
`);
  assert.equal(evaluateFileAccess(execOnly, 'scripts/x.sh', { ...opts, operation: 'access' }).action, 'allow');
  assert.equal(evaluateFileAccess(execOnly, 'scripts/x.sh', { ...opts, operation: 'execute' }).action, 'deny');
});

test('an allow is never widened, so a write-only allow does not grant a read', () => {
  // The same widening on an allow would hand out access to a path whose
  // actions the policy only meant to permit for writes.
  // First match wins, so the narrower allow comes first -- this is the shape
  // `.raytrace/files.yaml` documents for carving an exception out of a deny.
  const writeAllow = policy(`
rules:
  - pattern: "secrets/public/**"
    action: allow
    operations: [write]
  - pattern: "secrets/**"
    action: deny
`);
  assert.equal(evaluateFileAccess(writeAllow, 'secrets/public/cache.json', { ...opts, operation: 'write' }).action, 'allow');
  assert.equal(evaluateFileAccess(writeAllow, 'secrets/public/cache.json', { ...opts, operation: 'access' }).action, 'deny');
  assert.equal(evaluateFileAccess(writeAllow, 'secrets/public/cache.json', { ...opts, operation: 'read' }).action, 'deny');
});

test('a rule with no operations list still covers an access', () => {
  const blanket = policy('rules:\n  - pattern: "secrets/**"\n    action: deny\n');
  assert.equal(evaluateFileAccess(blanket, 'secrets/key', { ...opts, operation: 'access' }).action, 'deny');
});

test('the recorded violation for a denied shell target is a deny, not a silent allow', () => {
  // End to end over a recorded command: this is what the report reads.
  const violations = evaluateCallFileViolations({
    command: 'cat secrets/key',
    filePolicy: scopedDeny,
    workspaceRoot: '/workspace',
    virtualRoots: ['/'],
    homeDir: '/home/node',
  });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].canonical_path, '/workspace/secrets/key');
  assert.equal(violations[0].action, 'deny');
});

test('an unscoped path under the same policy is still allowed', () => {
  const violations = evaluateCallFileViolations({
    command: 'cat src/app.js',
    filePolicy: scopedDeny,
    workspaceRoot: '/workspace',
    virtualRoots: ['/'],
    homeDir: '/home/node',
  });
  assert.deepEqual(violations, []);
});
