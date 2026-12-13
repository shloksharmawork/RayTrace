// A shell comment is not part of the command. `describeClause` reads the
// clause for redirections before anything else, so a `>` or `<` inside a
// trailing comment was taken for the operator and the comment's next word for
// the file:
//
//   cat file.txt # note > here      said  wrote here
//   echo hi # > out.txt             said  wrote out.txt
//
// The run did neither. A reader auditing the trace is told the agent wrote a
// file it never touched, and the file it actually read is replaced by that.

import assert from 'node:assert/strict';
import test from 'node:test';

import { describeCommand } from './exec-narrative.mjs';

test('a redirect inside a trailing comment is not a redirect', () => {
  const cases = [
    ['cat file.txt # note > here', 'read file.txt'],
    ['cat package.json  # see > deps', 'read package.json'],
    ['echo hi # > out.txt', 'printed "hi"'],
    ['grep foo a.txt # search > results.txt', 'searched for "foo" in a.txt'],
    ['ls src # check < later', 'listed the files in src'],
  ];
  for (const [command, expected] of cases) {
    assert.equal(describeCommand(command), expected, command);
  }
});

test('a comment with no redirect in it is dropped too', () => {
  // The comment is not part of what ran, so it does not belong in the reading
  // either -- `read file.txt, #, comment` is noise.
  assert.equal(describeCommand('cat file.txt # comment'), 'read file.txt');
  assert.equal(describeCommand('ls #'), 'listed the files here');
});

test('a # that is not at the start of a word is not a comment', () => {
  // `a.txt#` is one word to the shell; the `#` is part of the file name.
  assert.match(describeCommand('cat a.txt# not a comment'), /a\.txt#/);
});

test('a # inside quotes is not a comment', () => {
  assert.equal(describeCommand('echo "a # b"'), 'printed "a # b"');
  assert.equal(describeCommand("echo 'x # y'"), 'printed "x # y"');
});

test('a real redirect before a comment still reads as a write', () => {
  // The comment is stripped, the redirect is not: `echo hi > out.txt # note`.
  assert.equal(describeCommand('echo hi > out.txt # note'), 'wrote out.txt');
});

test('an escaped # is not a comment', () => {
  // `\#` is a literal, so the word continues rather than starting a comment.
  // A backslash in a string literal is the one place a shell-shaped test can
  // differ between Node versions, so the input is built from the code units
  // rather than written into the literal.
  const command = `echo a ${String.fromCharCode(92)}# b`;
  assert.equal(command, 'echo a \\# b');
  assert.equal(describeCommand(command), 'printed "a # b"');
});

// Review round 1. Two things were wrong.
//
// An escaped quote inside double quotes closes nothing: `\"` is a literal
// quote character, so a `#` after it is still inside the string. The stripper
// only knew about `\` outside quotes, so it ended the string early, cut at the
// `#`, and the real redirect went with it.
//
// And the comment has to come off before the clause splitter runs, not after:
// `cat f.txt # then; rm -rf build` is one command with a comment on the end,
// not two commands.

test('an escaped quote inside double quotes does not end the string', () => {
  const command = `echo "x ${'\\"'} # y ${'\\"'} z" > out.txt`;
  assert.equal(describeCommand(command), 'wrote out.txt', command);
});

test('a backslash inside single quotes is literal, not an escape', () => {
  // In single quotes `\` is an ordinary character and the quote still closes
  // at the next `'`. The escape rule must not swallow the closing quote.
  assert.equal(describeCommand(`echo 'a ${'\\'} # b' > out.txt`), 'wrote out.txt');
});

test('quote state carries across newlines', () => {
  // Review round 3: stripping line by line restarted outside quotes, so a `#`
  // on a later line of a quoted string was taken for a comment and the closing
  // quote went with it. A commit message with a Markdown heading is the shape.
  const command = 'git commit -m "Fix parser\n\n# details" && git push';
  assert.equal(
    describeCommand(command),
    'saved the changes as a commit (git commit), then uploaded its commits (git push)',
  );
  // The same with a heading that looks like a redirect.
  assert.equal(
    describeCommand('git commit -m "Fix parser\n\n# > out.txt" && ls'),
    'saved the changes as a commit (git commit), then listed the files here',
  );
});

test('a comment ends at the newline, not at the end of the command', () => {
  // Review round 2: the first version dropped everything from the `#` onward,
  // so a command on the next line disappeared from the audit. It ran; it has
  // to be narrated.
  assert.equal(
    describeCommand('cat a.txt # note\nrm -rf build'),
    'read a.txt, then deleted build',
  );
  assert.equal(
    describeCommand('ls -la # list\ncat f.txt'),
    'listed the files here, including hidden ones, then read f.txt',
  );
});

test('a comment ends the command, including its separators', () => {
  // The `;` is inside the comment, so nothing after it ran.
  assert.equal(describeCommand('cat f.txt # then; rm -rf build'), 'read f.txt');
  assert.equal(describeCommand('ls # note && rm -rf build'), 'listed the files here');
  assert.equal(describeCommand('cat a.txt # x | rm -rf build'), 'read a.txt');
});

test('a real separator before a comment still splits', () => {
  // The `;` is not in a comment: both commands ran.
  assert.equal(describeCommand('ls; cat f.txt # note'), 'listed the files here, then read f.txt');
});
