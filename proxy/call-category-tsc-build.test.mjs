// `tsc` was the only build tool the trace called a test.
//
// Everything else in the trace already says tsc builds:
//
//   classifyCommandActions('tsc')  -> [{ kind: 'build' }]
//   claim patterns                 -> `tsc ... completed` is a build claim
//   a package script               -> `npm run build` is a build
//
// but call-category listed `tsc` in its plain TEST set, so the Tool column
// showed "Test" for `tsc` and every `npx tsc` in a trace, and the tests that
// actually ran were counted in the same bucket. `tsc` emits into the project
// (or beside the sources) unless it is asked not to.

import assert from 'node:assert/strict';
import test from 'node:test';

import { shellCategory } from './call-category.mjs';
import { classifyCommandActions } from './build-install-claims.mjs';

test('tsc is a build, agreeing with the rest of the trace', () => {
  for (const command of ['tsc', 'tsc -p .', 'tsc --build', 'npx tsc', 'tsc -p tsconfig.json --pretty false']) {
    assert.equal(shellCategory(command), 'build', command);
    assert.deepEqual(classifyCommandActions(command).map((action) => action.kind), ['build'], command);
  }
});

test('--noEmit is the one form that only checks', () => {
  // It writes nothing, so it is a check -- the same answer `tsc --noEmit`
  // gives elsewhere in the trace, and what a typecheck script is.
  assert.equal(shellCategory('tsc --noEmit'), 'test');
  assert.equal(shellCategory('npx tsc --noEmit'), 'test');
  assert.equal(shellCategory('tsc --noEmit --pretty false'), 'test');
});

test('tsc asked only for its version or help is not a build', () => {
  for (const command of ['tsc --version', 'tsc -v', 'tsc --help', 'tsc --init']) {
    assert.equal(shellCategory(command), 'run', command);
  }
});

test("the other compilers and checkers are unchanged", () => {
  assert.equal(shellCategory('eslint .'), 'test');
  assert.equal(shellCategory('eslint --fix .'), 'edit');
  assert.equal(shellCategory('vite build'), 'build');
  assert.equal(shellCategory('gcc -o a.out main.c'), 'build');
  assert.equal(shellCategory('prettier --check .'), 'test');
  assert.equal(shellCategory('npm run build'), 'build');
});
