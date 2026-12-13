// npm's own short forms for its verbs (npm help 7 npm-scripts):
//
//   npm t                    is `npm test`
//   npm tst                  is `npm test`
//   npm r <script>           is `npm run <script>`
//   npm rum <script>         is `npm run <script>`
//
// and `run`/`run-script` read the script after them, so `npm run t` is `npm
// test` -- the alias is a script name there, not a verb.
//
// Both modules got this half right and disagreed:
//
//   npm t          category test   test runner true    (the bare form was known)
//   npm run t      category null   test runner false   (the same run, unplaced)
//   npm r test     category null   test runner false   (the verb alias was unknown)
//
// The consequence is the one #705 and #726 describe: the trace disagrees with
// itself, `npm run t` is not a test run as far as the claim checks go, and the
// Tool column shows a bare Bash call for a test that did run.

import assert from 'node:assert/strict';
import test from 'node:test';

import { shellCategory } from './call-category.mjs';
import { isTestRunnerCommand } from './test-claims.mjs';
import { describeCommand } from './exec-narrative.mjs';

test('every spelling of `npm test` is placed as a test', () => {
  for (const command of ['npm test', 'npm t', 'npm tst', 'npm run test', 'npm run t', 'npm r test', 'npm rum test', 'npm run-script test']) {
    assert.equal(shellCategory(command), 'test', command);
    assert.equal(isTestRunnerCommand(command), true, command);
  }
});

test('the alias resolves the same way for yarn, pnpm and bun', () => {
  // `yarn run t` is the same script as `yarn t`; only npm has `npm r`.
  for (const command of ['yarn t', 'yarn run t', 'pnpm t', 'pnpm run t', 'bun t', 'bun run t']) {
    assert.equal(isTestRunnerCommand(command), true, command);
  }
});

test('a non-test script is not turned into a test run by the alias', () => {
  // `lint` is a check, so it is placed as a test -- but it is not a test
  // *runner*, and the alias must not make the claim checks think it is.
  for (const command of ['npm run lint', 'npm r lint', 'npm run build', 'npm run start', 'npm r build']) {
    assert.equal(isTestRunnerCommand(command), false, command);
  }
  assert.equal(shellCategory('npm run build'), 'build');
  assert.equal(shellCategory('npm run start'), 'run');
  assert.equal(shellCategory('npm run dev'), 'run');
  assert.equal(shellCategory('npm r build'), 'build');
});

test("npm's other verbs are not read as `run`", () => {
  // Only the aliases resolve; `npm ls` is still a read and `npm install` a build.
  assert.equal(shellCategory('npm ls'), 'read');
  assert.equal(shellCategory('npm install'), 'build');
  assert.equal(isTestRunnerCommand('npm test'), true);
  assert.equal(isTestRunnerCommand('npm install'), false);
});

test('the sentence names the script, not npm\'s short verb', () => {
  // `npm r build` is `npm run build`, so it read "ran the build script" -- not
  // "ran the r script", which named the verb instead of what ran.
  assert.equal(describeCommand('npm r test'), 'ran the test script');
  assert.equal(describeCommand('npm rum test'), 'ran the test script');
  assert.equal(describeCommand('npm r build'), 'ran the build script');
  assert.equal(describeCommand('npm run build'), 'ran the build script');
});
