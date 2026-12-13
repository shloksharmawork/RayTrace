import assert from 'node:assert/strict';
import test from 'node:test';

import { describeCommand } from './exec-narrative.mjs';

// A `>` or `<` inside a quoted run is text the command prints, searches for,
// or reads -- not a redirection. The clause used to be cleaned with
// /\s*\d*>>?\s*\S+/ before it was split into words, so the quote was invisible
// to the operator and the rest of the pattern was eaten.

test('a > inside quotes is part of what echo prints', () => {
  assert.equal(describeCommand('echo "a > b"'), 'printed "a > b"');
});

test('a < inside quotes is part of what echo prints', () => {
  assert.equal(describeCommand('echo "x < y"'), 'printed "x < y"');
});

test('a > inside quotes survives into the search pattern', () => {
  assert.equal(describeCommand('grep "a > b" src/foo.js'), 'searched for "a > b" in src/foo.js');
});

test('a < inside quotes survives into the search pattern', () => {
  assert.equal(describeCommand('grep "x < y" src/foo.js'), 'searched for "x < y" in src/foo.js');
});

test('single quotes keep HTML around a > and a < whole', () => {
  // `grep '<div>' src/app.html` used to read "searched for " src/app.html" --
  // the whole pattern, quotes included, was taken for a redirect target.
  assert.equal(describeCommand("grep '<div>' src/app.html"), 'searched for "<div>" in src/app.html');
});

test('a real redirect still reads as a write', () => {
  assert.equal(describeCommand('echo hello > /tmp/out.txt'), 'wrote /tmp/out.txt');
  assert.equal(describeCommand('cat src/a.js > src/b.js'), 'wrote src/b.js');
  assert.equal(describeCommand('echo hi >> /tmp/log.txt'), 'wrote /tmp/log.txt');
});

test('a quoted redirect target still reads as a write', () => {
  assert.equal(describeCommand('echo hi > "my report.md"'), 'wrote my report.md');
});

test('a descriptor copy is not a redirect to a file', () => {
  assert.equal(
    describeCommand('ls -la 2>/dev/null'),
    'listed the files here, including hidden ones',
  );
  assert.equal(
    describeCommand('npm test > /tmp/out.log 2>&1'),
    describeCommand('npm test > /tmp/out.log'),
  );
});

test('a read redirect does not turn a command into a different one', () => {
  // `wc -l < f` has no file argument left, so there is nothing a rule can
  // prove from the text and the caller shows the command verbatim.
  assert.equal(describeCommand('wc -l < src/a.js'), null);
  assert.equal(describeCommand('wc -l src/a.js'), 'counted the lines in src/a.js');
});

test('unquoted redirects in the middle of a pipeline keep their neighbours', () => {
  assert.equal(
    describeCommand('cat src/a.js > out.txt && wc -l out.txt'),
    'wrote out.txt, then counted the lines in out.txt',
  );
});

// Review: two cases that were worse than main, plus the descriptor copy that
// both main and this branch read as a file before.

test('a descriptor copy writes no file and leaves no number behind', () => {
  // `cat package.json 2>&1` used to read as `wrote &1` -- the redirect scan saw
  // the `>` in `2>&1` and took `&1` for the file name.
  assert.equal(describeCommand('cat package.json 2>&1'), 'read package.json');
  assert.equal(describeCommand('ls src 2>&1'), 'listed the files in src');
  assert.equal(describeCommand('echo hi 2>&1'), 'printed "hi"');
});

test('a descriptor copy does not leave the descriptor digit behind', () => {
  // The `>&1` was dropped but the `2` already copied was not, so this used to
  // come back as `cat package.json 2`.
  const out = describeCommand('cat package.json 2>&1');
  assert.equal(out.includes('2'), false, `the number survived: ${out}`);
});

test("a backslash-escaped quote is text, not the start of a quoted run", () => {
  // `don\'t` opened a quoted run, so everything after it counted as quoted and
  // the real `> out.txt` was kept as part of the pattern.
  assert.equal(describeCommand("grep don\\'t notes.md > out.txt"), 'searched for "don\'t" in notes.md');
});
