// A token written under a flag that can only mean a credential is a secret by
// position, and the spaced-flag scanner already says so -- for any value its
// default test can see. The test had a hole: a value of pure hex is waved
// through as "a git sha" before the length and entropy checks are reached.
//
//   tool --token 3f9a1c7b5e2d4a6f8b0c1d2e3f4a5b6c      kept in the clear
//   tool --token=a1b2c3d4e5f60718293a4b5c6d7e8f9012345678  kept in the clear
//   tool --api-key 3f9a1c7b5e2d4a6f8b0c1d2e3f4a5b6c    kept in the clear
//
// 32-hex is Datadog's API key and Twilio's auth token; 40-hex is Sentry's and
// many other provider keys. src/report.mjs masks these on the same command
// line, so the trace and the exported report disagreed about one call: the
// report says `[REDACTED]`, the trace keeps the token.
//
// The sha exception is still right where the name could hold a hash, which is
// what it was written for: `cache_key`, `token_sha`, `commitSha` and an
// ordinary `git checkout <sha>` stay readable.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redact, looksLikeSecretValue } from './redact.mjs';

const marker = (type) => `[REDACTED:${type}]`;
const hex32 = '3f9a1c7b5e2d4a6f8b0c1d2e3f4a5b6c';
const hex40 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

test('a 32-hex token under a spaced credential flag is masked', () => {
  assert.equal(redact(`tool --token ${hex32}`).text, `tool --token ${marker('secret')}`);
  assert.equal(redact(`datadog --api-key ${hex32}`).text, `datadog --api-key ${marker('secret')}`);
  assert.equal(redact(`tool --secret ${hex32}`).text, `tool --secret ${marker('secret')}`);
});

test('a 32- or 40-hex token under the = form is masked', () => {
  assert.equal(redact(`tool --token=${hex32}`).text, `tool --token=${marker('secret')}`);
  // A 40-hex value is also matched by the generic credential patterns, which
  // write their own marker; this asserts the value is masked, not the label.
  assert.ok(redact(`tool --api-key=${hex40}`).text.includes('[REDACTED'), 'api-key=' + hex40);
  assert.equal(redact(`tool --client-secret=${hex32}`).text, `tool --client-secret=${marker('secret')}`);
});

test('the report-side mask agrees with the trace on the same command', () => {
  // Before this fix the trace kept the value and the report's FLAG_SECRET
  // pattern masked it, so a reviewer saw two different commands for one call.
  for (const command of [`tool --token ${hex32}`, `tool --token=${hex40}`, `oras login r --password ${hex32}`]) {
    assert.ok(redact(command).text.includes('[REDACTED'), command);
  }
});

test('a name that can hold a hash keeps its sha', () => {
  const safe = [
    `tool --token-sha ${hex32}`,
    `cache_key=${hex32}`,
    `token_sha=${hex32}`,
    `commitSha=${hex32}`,
    `git checkout ${hex40}`,
    'git log --format=%H 3f9a1c7b',
    'git rev-parse HEAD',
  ];
  for (const command of safe) {
    assert.equal(redact(command).text, command, command);
  }
});

test('the short sha and a plain hex literal are unchanged', () => {
  // A 7-character sha is shorter than any credential rule looks at.
  assert.equal(redact('git show 3f9a1c7').text, 'git show 3f9a1c7');
  assert.equal(redact(`echo ${hex32}`).text, `echo ${hex32}`);
});

test('looksLikeSecretValue takes the decision from the caller', () => {
  const options = { minLength: 8, minEntropy: 2.5 };
  // Under a name that could hold a commit id it is a sha, as before.
  assert.equal(looksLikeSecretValue(hex32, options), false);
  // Under a flag that can only mean a credential it is a token.
  assert.equal(looksLikeSecretValue(hex32, { ...options, gitShaIsSecret: true }), true);
});

test('a value that is not hex is unaffected', () => {
  const mixed = 'Xk9mQ2vT7pL4nR8sB3wY6zA1cD5eF0gH';
  assert.equal(redact(`tool --token ${mixed}`).text, `tool --token ${marker('secret')}`);
});
