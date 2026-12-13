// Every other part of the trace already knows bun is a package manager:
// call-category places `bun install` as a build and `bun test` as a test, and
// the install/test claim rules list it next to npm, yarn and pnpm. Only the
// sentence was blind to it, because the switch named three programs.
//
//   bun install     null    (npm install, yarn install, pnpm install -> installed dependencies)
//   bun add lodash  null
//   bun test        null
//   bun run build   null
//   bun x vite      null
//
// A call with no sentence is one the reader cannot check, and installs and
// test runs are exactly the rows people look for in a trace.

import assert from 'node:assert/strict';
import test from 'node:test';

import { describeCommand } from './exec-narrative.mjs';

test('bun installs dependencies the way the other package managers do', () => {
  assert.equal(describeCommand('bun install'), 'installed dependencies');
  assert.equal(describeCommand('bun install --frozen-lockfile'), 'installed dependencies');
  assert.equal(describeCommand('bun i'), 'installed dependencies');
  assert.equal(describeCommand('bun add lodash'), 'installed dependencies');
});

test('bun runs and tests scripts by name', () => {
  assert.equal(describeCommand('bun test'), 'ran the test script');
  assert.equal(describeCommand('bun run build'), 'ran the build script');
  assert.equal(describeCommand('bun run lint'), 'ran the lint script');
  // bun runs a package script named without `run`, like pnpm.
  assert.equal(describeCommand('bun build'), 'ran the build script');
});

test('bun exec names the binary it runs', () => {
  assert.equal(describeCommand('bun x vite'), 'ran vite (via bun exec)');
  assert.equal(describeCommand('bun exec tsc'), 'ran tsc (via bun exec)');
});

test('a bun file is a script path, not a package script', () => {
  assert.equal(describeCommand('bun index.ts'), 'ran the index.ts script');
});

test('the other package managers are unchanged', () => {
  assert.equal(describeCommand('npm install'), 'installed dependencies');
  assert.equal(describeCommand('npm ci'), 'installed dependencies');
  assert.equal(describeCommand('yarn add lodash'), 'installed dependencies');
  assert.equal(describeCommand('pnpm i'), 'installed dependencies');
  assert.equal(describeCommand('npm test'), 'ran the test script');
  assert.equal(describeCommand('npm x vite'), 'ran vite (via npm exec)');
});

test('an option still does not become the script name', () => {
  // `npm --prefix app run build` names the script after its options.
  assert.equal(describeCommand('bun --cwd app run build'), 'ran the build script');
});
