// `>|` is the noclobber override: `set -o noclobber` makes `>` refuse to
// overwrite an existing file, and `>|` is how a command says it means it.
// It is the same write as `>`, one more character.
//
// The narration did not know that. `splitShell` read the `|` as a pipe, so
// `echo hi >| out.txt` became two clauses -- `echo hi >` and `out.txt` -- and
// neither is a write. The trace said the command printed something and
// stopped, and the file it wrote never appeared:
//
//   echo hi >| out.txt      printed "hi"       (it wrote out.txt)
//   cat a.txt >| b.txt      read a.txt         (it also wrote b.txt)
//
// For a trace a reviewer uses to see what an agent touched, the write is the
// part that matters and it was the part missing.

import assert from 'node:assert/strict';
import test from 'node:test';

import { describeCommand } from './exec-narrative.mjs';

test('a >| redirect reads as a write, like a plain >', () => {
  const cases = [
    ['echo hi >| out.txt', 'wrote out.txt'],
    ['echo hi >|out.txt', 'wrote out.txt'],
    ['cat a.txt >| b.txt', 'wrote b.txt'],
    ['printf x >| y.txt', 'wrote y.txt'],
  ];
  for (const [command, expected] of cases) {
    assert.equal(describeCommand(command), expected, command);
  }
});

test('a >| redirect is not narrated as a pipe', () => {
  // The bug said `printed "hi"`: it read the `|` as a pipe and dropped the
  // write. Nothing about a pipe belongs in the reading.
  const said = describeCommand('echo hi >| out.txt');
  assert.equal(/piped|then/.test(said ?? ''), false, said);
});

test('a >| target is a write target, not a read argument', () => {
  // The other half of the same bug: after dropping the redirect, the file name
  // must not be left behind as an argument. `listed the files in f.txt` says
  // `ls` looked in a file.
  assert.equal(describeCommand('ls >| f.txt'), 'listed the files here');
  assert.equal(describeCommand('ls >|f.txt'), 'listed the files here');
});

test('a real pipe still pipes', () => {
  // The `|` in `>|` is the operator; every other `|` is unchanged.
  assert.equal(describeCommand('cat f | grep x'), 'read f');
  assert.equal(describeCommand('ls | wc -l'), 'listed the files here');
  assert.equal(describeCommand('cat f 2>&1 | tee log'), 'read f');
});

test('the plain forms are unchanged', () => {
  assert.equal(describeCommand('echo hi > out.txt'), 'wrote out.txt');
  assert.equal(describeCommand('echo hi >> out.txt'), 'wrote out.txt');
  assert.equal(describeCommand('ls > f.txt'), 'listed the files here');
});
