import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor, redactValue } from './redact.mjs';

// Fake values in the shapes real providers use. Datadog API keys and Twilio
// auth tokens are 32 hex digits; Heroku API keys and Postmark server tokens
// are UUIDs. The git SHA / UUID exemption used to let all of them through,
// even right after a name that can only mean a credential.
const HEX32 = '3f9a1c7e5b2d4086a1c3e5f7092b4d6e';
const UUID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const SHA40 = '9fceb02d0ae598e95dc970b74767f19372d61af8';
const redact = (text) => createRedactor({}).redact(text);

const LEAKS = [
  [`DD_API_KEY=${HEX32}`, 'DD_API_KEY=[REDACTED:secret]'],
  [`export DATADOG_API_KEY="${HEX32}"`, 'export DATADOG_API_KEY="[REDACTED:secret]"'],
  [`TWILIO_AUTH_TOKEN=${HEX32}`, 'TWILIO_AUTH_TOKEN=[REDACTED:secret]'],
  [`HEROKU_API_KEY=${UUID}`, 'HEROKU_API_KEY=[REDACTED:secret]'],
  [`POSTMARK_SERVER_TOKEN=${UUID}`, 'POSTMARK_SERVER_TOKEN=[REDACTED:secret]'],
  [`MAILGUN_PRIVATE_KEY: ${HEX32}`, 'MAILGUN_PRIVATE_KEY: [REDACTED:secret]'],
  [`client_secret = "${UUID}"`, 'client_secret = "[REDACTED:secret]"'],
  [`{"api_key": "${UUID}"}`, '{"api_key": "[REDACTED:secret]"}'],
  [`{"accessToken":"${HEX32}"}`, '{"accessToken":"[REDACTED:secret]"}'],
  [`datadog-agent --api-key ${HEX32} status`, 'datadog-agent --api-key [REDACTED:secret] status'],
  [`tool --auth-token=${UUID} run`, 'tool --auth-token=[REDACTED:secret] run'],
  [`DB_PASSWORD=${HEX32}`, 'DB_PASSWORD=[REDACTED:secret]'],
];

for (const [input, expected] of LEAKS) {
  test(`a hex or UUID credential is masked: ${input.slice(0, 40)}`, () => {
    const { text, count } = redact(input);
    assert.equal(text, expected);
    assert.equal(count, 1);
  });
}

test('a JSON object key that names a credential masks a hex or UUID value', () => {
  const { value: out, count } = redactValue({ api_key: UUID, auth_token: HEX32, request_id: UUID, commit: SHA40 });
  assert.equal(count, 2);
  assert.equal(out.api_key, '[REDACTED:secret]');
  assert.equal(out.auth_token, '[REDACTED:secret]');
  assert.equal(out.request_id, UUID);
  assert.equal(out.commit, SHA40);
});

const READABLE = [
  `commit ${SHA40}`,
  `GIT_COMMIT=${SHA40}`,
  `REQUEST_ID=${UUID}`,
  `cache_key: ${SHA40}`,
  `token_sha=${SHA40}`,
  `api_key_id=${UUID}`,
  `API_KEY_ID: ${UUID}`,
  `secret_hash=${HEX32}`,
  `session_token=${UUID}`,
  `page_token=${HEX32}`,
  `next_token: ${UUID}`,
  `sha256_key=${HEX32}`,
  `api_key=${SHA40.slice(0, 12)}`,
  `trace id ${UUID} for api key rotation`,
  `{"secret_ref": "${UUID}"}`,
];

for (const line of READABLE) {
  test(`a SHA or UUID under a non-credential name stays readable: ${line.slice(0, 40)}`, () => {
    const { text, count } = redact(line);
    assert.equal(text, line);
    assert.equal(count, 0);
  });
}

test('redaction stays idempotent over the masked output', () => {
  for (const [input] of LEAKS) {
    const once = redact(input).text;
    assert.equal(redact(once).text, once);
  }
});
