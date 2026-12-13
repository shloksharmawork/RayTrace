import assert from 'node:assert/strict';
import test from 'node:test';

import { createRedactor, looksLikeSecretValue } from './redact.mjs';

// Test values are assembled at runtime from obviously fake parts, so this file
// never contains a string that a secret scanner (or somebody grepping a
// checkout) would mistake for a real credential.
const picked = (a, b, c) => `${a}${b}${c}`;
const PASSPHRASE = picked('S3cr3t', 'P4ssw0rd', '!');
const SHORT_PW = picked('hunter', '2hunter', '2');

const redact = (text) => createRedactor({}).redact(text);

// Every spelling of a credential-only flag, spaced and joined.
const FLAGS = [
  '--token',
  '--api-key',
  '--apikey',
  '--api_key',
  '--secret',
  '--client-secret',
  '--access-token',
  '--auth-token',
  '--private-key',
  '--secret-key',
  '--credential',
];

for (const flag of FLAGS) {
  test(`a low-entropy value under ${flag} is masked when spaced`, () => {
    const command = `mytool ${flag} ${PASSPHRASE} --region eu-west-1`;
    const res = redact(command);
    assert.equal(res.text.includes(PASSPHRASE), false);
    assert.match(res.text, /\[REDACTED:secret\]/);
    // The rest of the command survives.
    assert.match(res.text, /--region eu-west-1$/);
    assert.equal(res.count, 1);
  });

  test(`a low-entropy value under ${flag} is masked when joined`, () => {
    const res = redact(`mytool ${flag}=${PASSPHRASE} --region eu-west-1`);
    assert.equal(res.text.includes(PASSPHRASE), false);
    assert.match(res.text, /\[REDACTED:secret\]/);
    assert.equal(res.count, 1);
  });
}

test('a person-chosen passphrase is a secret even though it is not random', () => {
  // The point of the bug: 14 characters at 3.38 bits each failed the default
  // 16-character, 3.5-bit test that a merely name-adjacent value still uses.
  assert.equal(looksLikeSecretValue(PASSPHRASE), false);
  assert.equal(looksLikeSecretValue(PASSPHRASE, { minLength: 8, minEntropy: 2.5 }), true);
  assert.equal(redact(`cli --token ${PASSPHRASE}`).text.includes(PASSPHRASE), false);
});

test('a repeated-word password under a credential flag is masked', () => {
  assert.equal(redact(`cli --secret ${SHORT_PW}`).text.includes(SHORT_PW), false);
});

test('names that only contain a secret word keep the strict test', () => {
  // `--max-tokens`, `--token-limit`, `--password-file` name a number or a path,
  // not a credential; nothing about them warrants a looser test.
  for (const command of [
    'mytool --max-tokens 4096',
    'mytool --token-limit 100',
    'mytool --password-file /etc/app.pw',
    'mytool --bypass-cache true',
    'node --max-old-space-size=4096 app.js',
    'ls --color=auto',
  ]) {
    assert.equal(redact(command).text, command);
  }
});

test('a JSON credential file keeps its non-secret fields readable', () => {
  const text = '"auth": "aGVsbG8gd29ybGQsIG5vIGNvbG9uIGhlcmU="';
  assert.equal(redact(text).text, text);
});

test('a flag that takes no value is left alone', () => {
  const command = 'psql --password --username postgres';
  assert.equal(redact(command).text, command);
});

test('the report redactor and the proxy redactor agree on these flags', async () => {
  const { redactSecrets } = await import('../src/report.mjs');
  for (const flag of FLAGS) {
    const command = `mytool ${flag} ${PASSPHRASE} --region eu-west-1`;
    assert.equal(redact(command).text.includes(PASSPHRASE), false, `proxy leaked ${flag}`);
    assert.equal(redactSecrets(command).text.includes(PASSPHRASE), false, `report leaked ${flag}`);
  }
});

test('bare assignments in code keep the strict test and stay readable', () => {
  for (const line of [
    'const token = response.token;',
    'token: csrfToken,',
    "fetch(url, { credentials: 'same-origin' })",
  ]) {
    assert.equal(redact(line).text, line);
  }
});

// Review round 2: the flag rule must sit alongside main's `passwordish`
// expression, not replace it. `credentialish` had dropped the `(?:^|[_.-])pw$`
// branch, so `_PW` names fell back to the strict test and leaked.

test('a _PW name is still a password name', () => {
  for (const line of ['DB_PW=Summer2024x', 'SMTP_PW=hunter2hunter2', 'pw=Summer2024x']) {
    const res = redact(line);
    assert.equal(res.text.includes('Summer2024x'), false, `${line} leaked its value`);
    assert.equal(res.text.includes('hunter2hunter2'), false, `${line} leaked its value`);
    assert.match(res.text, /\[REDACTED:secret\]/);
  }
});

test('main\'s passwordish expression is what masks a _PW name, not the flag rule', () => {
  // No leading `-`, so the flag rule cannot be the reason these are masked.
  for (const line of ['DB_PW=Summer2024x', 'SMTP_PW=hunter2hunter2']) {
    assert.equal(line.startsWith('-'), false);
    assert.equal(redact(line).text.includes('2024'), false);
  }
});

// Review round 3: `flat` -- the "this value is not a nested blob" test -- was
// gating the password rule as well as the flag rule. Main gives every
// pass/pwd/_PW name the loose test whatever the value holds, so a value with a
// `:`, `=` or quote in it was exported in the clear.

test('a pass/pwd/_PW value with a separator in it is still masked', () => {
  for (const line of [
    'DB_PASSWORD=Summer:2024x',
    'PGPASSWORD=p4ss:w0rd!x',
    '--password=Summer:2024x',
    'SMTP_PW=hunter2=hunter2',
  ]) {
    const res = redact(line);
    assert.match(res.text, /\[REDACTED:secret\]/, `${line} was not masked`);
    for (const fragment of ['Summer', 'p4ss', 'hunter2']) {
      assert.equal(res.text.includes(fragment), false, `${line} leaked ${fragment}`);
    }
  }
});

test('flat gates the flag rule only, and the three code lines stay readable', () => {
  // These hold `:`, `=` and a quote, so `flat` is false for them. None of them
  // is a flag, and none names a pass/pwd, so nothing should mask them.
  for (const line of [
    'const token = response.token;',
    'token: csrfToken,',
    "fetch(url, { credentials: 'same-origin' })",
  ]) {
    const res = redact(line);
    assert.equal(res.text, line, `${line} was altered`);
    assert.equal(res.text.includes('[REDACTED'), false, `${line} was masked`);
  }
});

test('a flag rule still needs flat: a nested blob under --token stays readable', () => {
  const res = redact('mytool --token=client_secret:"abc"');
  assert.equal(res.text.includes('[REDACTED'), false);
});
