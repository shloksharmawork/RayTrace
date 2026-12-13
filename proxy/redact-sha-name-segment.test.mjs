import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor, redactValue } from './redact.mjs';

// A hex or UUID value under a credential name is masked unless the name says
// it holds a hash. `sha` used to be matched anywhere in the name, so any name
// that merely contains those three letters (`SHARED_SECRET`,
// `SHAREPOINT_CLIENT_SECRET`, `marshal_secret`) let the credential through.
const HEX32 = '3f9a1c7e5b2d4086a1c3e5f7092b4d6e';
const UUID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const SHA40 = '9fceb02d0ae598e95dc970b74767f19372d61af8';
const redact = (text) => createRedactor({}).redact(text);

const MASKED = [
  [`SHARED_SECRET=${HEX32}`, 'SHARED_SECRET=[REDACTED:secret]'],
  [`SHARED_ACCESS_KEY=${UUID}`, 'SHARED_ACCESS_KEY=[REDACTED:secret]'],
  [`export WEBHOOK_SHARED_SECRET="${HEX32}"`, 'export WEBHOOK_SHARED_SECRET="[REDACTED:secret]"'],
  [`SHAREPOINT_CLIENT_SECRET: ${UUID}`, 'SHAREPOINT_CLIENT_SECRET: [REDACTED:secret]'],
  [`marshal_secret = "${HEX32}"`, 'marshal_secret = "[REDACTED:secret]"'],
  [`{"sharedSecret":"${HEX32}"}`, '{"sharedSecret":"[REDACTED:secret]"}'],
  [`tool --shared-secret ${HEX32} run`, 'tool --shared-secret [REDACTED:secret] run'],
];

for (const [input, expected] of MASKED) {
  test(`a credential name that only contains "sha" is masked: ${input.slice(0, 40)}`, () => {
    const { text, count } = redact(input);
    assert.equal(text, expected);
    assert.equal(count, 1);
  });
}

test('JSON keys that contain "sha" inside a word are still credentials', () => {
  const { value: out, count } = redactValue({ shared_secret: HEX32, SHARED_ACCESS_KEY: UUID, token_sha: SHA40 });
  assert.equal(count, 2);
  assert.equal(out.shared_secret, '[REDACTED:secret]');
  assert.equal(out.SHARED_ACCESS_KEY, '[REDACTED:secret]');
  assert.equal(out.token_sha, SHA40);
});

// `sha` as a word of its own still names a hash, so these stay readable.
const READABLE = [
  `token_sha=${SHA40}`,
  `TOKEN_SHA=${SHA40}`,
  `sha256_key=${HEX32}`,
  `SHA256_API_KEY=${HEX32}`,
  `secret.sha1=${SHA40}`,
  `{"secretSha":"${HEX32}"}`,
  `{"apiKeySha256":"${HEX32}"}`,
  `{"authTokenSHA":"${HEX32}"}`,
];

for (const line of READABLE) {
  test(`a name with "sha" as its own word keeps the hash readable: ${line.slice(0, 40)}`, () => {
    const { text, count } = redact(line);
    assert.equal(text, line);
    assert.equal(count, 0);
  });
}
