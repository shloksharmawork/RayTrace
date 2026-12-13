// `>|` is the noclobber override: with `set -o noclobber`, `>` refuses to
// overwrite an existing file and `>|` says it means it. It is the same write
// as `>`, one more character.
//
// `partsOf` split on every `|`, so the override became a pipe: the clause
// ended before the target and neither half was a redirect. A call with no
// category is put to Jev, and one that says nothing about a write is the shape
// the dashboard shows as unrelated to the file it changed.
//
//   echo hi >| out.txt    null    (it writes out.txt)
//   cat f >| out.txt      null
//   ls >| f               null

import assert from 'node:assert/strict';
import test from 'node:test';

import { shellCategory } from './call-category.mjs';

test('a >| redirect is categorised as a write', () => {
  for (const command of ['echo hi >| out.txt', 'cat f >| out.txt', 'ls >| f', 'echo hi >|out.txt']) {
    assert.equal(shellCategory(command), 'write', command);
  }
});

test('a >| redirect is not left uncategorised', () => {
  // The bug left the call with no rule placed, which sends it to Jev.
  assert.notEqual(shellCategory('echo hi >| out.txt'), null);
});

test('a real pipe is unchanged', () => {
  // The `|` in `>|` is the operator; every other `|` still splits.
  assert.equal(shellCategory('cat f | grep x'), 'search');
  assert.equal(shellCategory('ls | wc -l'), 'search');
  assert.equal(shellCategory('cat f | head'), 'read');
  // `tee` writes its own file, so the pipe part places it as a write.
  assert.equal(shellCategory('cat f | tee log'), 'write');
});

test('the plain redirects are unchanged', () => {
  assert.equal(shellCategory('echo hi > out.txt'), 'write');
  assert.equal(shellCategory('echo hi >> out.txt'), 'edit');
  assert.equal(shellCategory('cat f 2>&1'), 'read');
  assert.equal(shellCategory('echo hi > /dev/null'), 'run');
});

test('a delete still wins over its redirect', () => {
  // A redirect must not turn a delete into a write.
  assert.equal(shellCategory('rm x >| log'), 'delete');
  assert.equal(shellCategory('rm x > log'), 'delete');
});
