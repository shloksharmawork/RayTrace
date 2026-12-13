// A credential-named identifier is a secret by position, so it gets the loose
// value test -- the same one a password name has always had.
//
// The default test is 16 characters at 3.5 bits per character. A key a provider
// hands out is routinely shorter: `abc123xyz789` is 12 characters at 3.58 bits
// and went to the export in the clear while `redactSecrets` in src/report.mjs
// masked the identical value. Two redactors, two answers, for a value that
// cannot mean anything but a credential.

import assert from 'node:assert/strict';
import test from 'node:test';

import { redact } from './redact.mjs';

const text = (value) => {
  const result = redact(value);
  return typeof result === 'string' ? result : result.text;
};

const masked = (value) => text(value).includes('[REDACTED');

// Eight characters, 3.0 bits each: below both thresholds, so only the loose
// test can catch it. A real value, so the assertions read as the bug does.
const SHORT = 'abc123xyz789';

test('a SCREAMING_CASE credential name masks a 12-character value', () => {
  // Each of these is how the environment spells the credential.
  for (const name of [
    'API_KEY',
    'GITHUB_TOKEN',
    'NPM_TOKEN',
    'OPENAI_API_KEY',
    'VERCEL_TOKEN',
    'SENTRY_AUTH_TOKEN',
    'AWS_SECRET_ACCESS_KEY',
    'SECRET_KEY',
    'PRIVATE_KEY',
  ]) {
    const line = `${name}=${SHORT}`;
    assert.equal(text(line).includes(SHORT), false, `${name} leaked its value`);
    assert.equal(masked(line), true, `${name} was not masked at all`);
  }
});

test('a credential name without a separator masks too', () => {
  // `GITHUBTOKEN` appears in older shells and in hand-written exports.
  for (const name of ['GITHUBTOKEN', 'OPENAIAPIKEY', 'STRIPESECRET']) {
    assert.equal(text(`${name}=${SHORT}`).includes(SHORT), false, `${name} leaked its value`);
  }
});

test('a lowercase config key still masks: a credential is one whatever its case', () => {
  // `aws_secret_access_key` in ~/.aws/config, `db.password` in a properties file.
  for (const name of ['aws_secret_access_key', 'db.password', 'stripe_secret']) {
    assert.equal(text(`${name}=${SHORT}`).includes(SHORT), false, `${name} leaked its value`);
  }
});

// The other half: widening the test must not start masking source.
test('code that names a token stays readable', () => {
  for (const line of [
    'const token = response.token;',
    'token: csrfToken,',
    "fetch(url, { credentials: 'same-origin' })",
    'const credentials = { a: 1 };',
    'apiTokenField = name',
  ]) {
    assert.equal(text(line), line, `${line} was altered`);
  }
});

test('a name that only contains a credential word is still strict', () => {
  // These are settings, not secrets. Under the loose test a short value would
  // be masked, which is the false positive this rule has to avoid.
  for (const line of ['MAX_TOKENS=4096', 'TOKEN_LIMIT=100', 'TOKEN_BUDGET=500', 'monkey=zoo', 'passkey=auth']) {
    assert.equal(text(line), line, `${line} was masked`);
  }
});

test('a short value under a non-credential name is still left alone', () => {
  // The loose test is scoped to credential names. An ordinary setting holding
  // the same short value is not a secret and must survive.
  assert.equal(text(`REGION=${SHORT}`), `REGION=${SHORT}`);
  assert.equal(text(`TIMEOUT=${SHORT}`), `TIMEOUT=${SHORT}`);
});

// Review round 1: the rule masked ordinary source. `CREDENTIAL_NAME` matches in
// any case, so camelCase object keys got the loose test, and `const TOKEN`
// looks like an environment variable. A property read is code, not a value.

test('a property read under a credential name stays unchanged', () => {
  for (const line of [
    'apiKey: config.apiKey,',
    'secretKey: options.secretKey,',
    'secret: response.secret,',
    'const TOKEN = response.token;',
  ]) {
    assert.equal(text(line), line, `${line} was altered`);
  }
});

// Review round 2: a plain identifier or a call is source too, and it went on
// being masked. The rule now needs a digit in the value: a credential written
// into a command carries one, and source that reads a variable does not.

test('an identifier or a call under a credential name stays unchanged', () => {
  for (const line of [
    'secret: clientSecret,',
    'secretKey: privateKey,',
    'apiKey: userApiKey,',
    'apiKey: config?.apiKey,',
    'secret: generateSecret(),',
  ]) {
    assert.equal(text(line), line, `${line} was altered`);
  }
});

test('a literal with a digit in it still masks', () => {
  // The half that must not regress while the source half is fixed.
  for (const [line, secretText] of [
    ['API_KEY=abc123xyz789', 'abc123xyz789'],
    ['API_KEY=hunter2hunter2', 'hunter2hunter2'],
    ['API_KEY=p4ssw0rd', 'p4ssw0rd'],
  ]) {
    assert.equal(text(line).includes(secretText), false, `${line} leaked`);
  }
});

test('a dotted path is code, so a literal under the same name still masks', () => {
  // The code-value guard is scoped to paths. A single word under a credential
  // name is a value and keeps the loose test -- `hunter2hunter2` (14 chars,
  // 3.5 bits) is masked, where a path read is left alone.
  assert.equal(text('apiKey: config.apiKey,'), 'apiKey: config.apiKey,');
  assert.equal(text('API_KEY=hunter2hunter2').includes('hunter2hunter2'), false);
  // `abcdabcdabcd` is 2.0 bits: below the loose test's 2.5, so it is readable
  // on main too. That is the pre-existing entropy floor, not this rule.
  assert.equal(text('API_KEY=abcdabcdabcd'), 'API_KEY=abcdabcdabcd');
});
