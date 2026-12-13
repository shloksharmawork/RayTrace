// A `.env` file is a place secrets are typed by hand, so the parser must not
// quietly turn a typo into a different value: `KEY="` used to become an empty
// value, which then ran as empty instead of failing where the person could see
// it. `parseEnvFile` had no tests at all before this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEnvFile, parseVarPairs } from '../src/env-profile.mjs';

test('inline comments do not become part of imported environment values', () => {
  assert.deepEqual(parseEnvFile('KEY=abc123 # rotated\nGREETING="hello # world" # note\nOTHER=abc#123\nEMPTY= # note\n'),
    { KEY:'abc123', GREETING:'hello # world', OTHER:'abc#123', EMPTY:'' });
  assert.deepEqual(parseEnvFile("KEY='keep # inside' # comment"), { KEY:'keep # inside' });
  assert.deepEqual(parseEnvFile('THEME="{"color":"#fff"}"\nKEY="ab"#cd"'),
    { THEME:'{"color":"#fff"}', KEY:'ab"#cd' });
  assert.throws(() => parseEnvFile('KEY="abc"#comment'), /unbalanced quote/);
  assert.throws(() => parseEnvFile('KEY="unclosed # comment'), /unbalanced quote/);
});

test('parseEnvFile: reads KEY=VALUE, export, comments and blank lines', () => {
  const text = [
    '# a comment',
    '',
    'PLAIN=value',
    'export EXPORTED=1',
    '  SPACED  =  kept  ',
    'EQUALS=a=b=c',
    'EMPTY=',
  ].join('\n');
  assert.deepEqual(parseEnvFile(text), {
    PLAIN: 'value',
    EXPORTED: '1',
    // The key is trimmed; the value keeps its space and loses the line's
    // trailing whitespace, which `trim()` removed before the split.
    SPACED: '  kept',
    EQUALS: 'a=b=c',
    EMPTY: '',
  });
});

test('parseEnvFile: unquotes a matching pair, including an empty one', () => {
  assert.deepEqual(parseEnvFile('A="quoted value"'), { A: 'quoted value' });
  assert.deepEqual(parseEnvFile("B='single'"), { B: 'single' });
  assert.deepEqual(parseEnvFile('C=""'), { C: '' });
  // Inner quotes that are not the delimiters are kept.
  assert.deepEqual(parseEnvFile('D="a\'b"'), { D: "a'b" });
});

test('parseEnvFile: a quote that is not at the start is ordinary text', () => {
  // These are valid values, and an earlier version of this check rejected
  // them: a quote only delimits when the value opens with it.
  assert.deepEqual(parseEnvFile('GREETING=say "hi"'), { GREETING: 'say "hi"' });
  assert.deepEqual(parseEnvFile('STRIPE_KEY=sk_live_abc"'), { STRIPE_KEY: 'sk_live_abc"' });
  assert.deepEqual(parseEnvFile("QUOTED=it's"), { QUOTED: "it's" });
  // Generated tokens and passwords end in a quote character often enough.
  assert.deepEqual(parseEnvFile('PW=k9"Qz2'), { PW: 'k9"Qz2' });
});

test('parseEnvFile: a value that opens with a quote must close it', () => {
  // `KEY="` is the reported case: one character, where startsWith and endsWith
  // are both true, so it used to become '' and the secret ran empty.
  for (const line of ['TOKEN="', "TOKEN='", 'TOKEN="abc', "TOKEN='abc", 'TOKEN="abc\'']) {
    assert.throws(() => parseEnvFile(line), /unbalanced quote/i, line);
  }
});

test('parseEnvFile: the error names the line, never the value', () => {
  const secret = 'sk-live-abcdef123456';
  // The message is shown at a terminal and can end up in a log, so it must not
  // echo what came after the `=`.
  assert.throws(() => parseEnvFile(`TOKEN="${secret}`), (err) => {
    assert.match(err.message, /line 1 of the file/);
    assert.ok(!err.message.includes(secret), 'the value leaked into the message');
    return true;
  });
  // The line number is the one in the file, not the offset in some buffer.
  assert.throws(() => parseEnvFile('A=1\n\nB=2\nTOKEN="oops'), /line 4 of the file/);
});

test('parseEnvFile: a line without `=` is rejected', () => {
  assert.throws(() => parseEnvFile('NOEQUALS'), /expected KEY=VALUE/i);
  assert.throws(() => parseEnvFile('=novalue'), /expected KEY=VALUE/i);
});

test('invalid environment entries never echo their contents', () => {
  const marker = 'DO_NOT_PRINT_PLACEHOLDER';
  for (const parse of [() => parseEnvFile(`FIRST=ok\n${marker}`), () => parseEnvFile(`=${marker}`),
    () => parseVarPairs([marker]), () => parseVarPairs([`=${marker}`])]) {
    assert.throws(parse, (error) => !error.message.includes(marker));
  }
});

test('parseVarPairs: reads repeated --var flags the same way', () => {
  assert.deepEqual(parseVarPairs(['A=1', 'B=two=2']), { A: '1', B: 'two=2' });
  assert.throws(() => parseVarPairs(['NOEQUALS']), /Invalid --var/);
});

test('env profile inputs preserve special variable names when serialized', () => {
  for (const vars of [parseEnvFile('__proto__=first\n__proto__=last\nconstructor=ok'),
    parseVarPairs(['__proto__=first', '__proto__=last', 'constructor=ok'])]) {
    assert.equal(Object.getPrototypeOf(vars), Object.prototype);
    assert.equal(Object.hasOwn(vars, '__proto__'), true);
    assert.deepEqual(JSON.parse(JSON.stringify({ ...vars })), JSON.parse('{"__proto__":"last","constructor":"ok"}'));
  }
});

test('parseVarPairs rejects whitespace-only keys without echoing the secret value', () => {
  const secret = 'sk_live_secret_value';
  assert.throws(() => parseVarPairs([`   =${secret}`]), (err) => /Invalid --var/.test(err.message) && !err.message.includes(secret));
});
