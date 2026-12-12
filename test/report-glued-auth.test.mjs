// A report line that authenticates with `-uuser:password` glued to the flag
// keeps the password readable, while the same pair typed with a space is
// masked. The stored trace is fine either way -- `proxy/redact.mjs` reads the
// flag to the end of the word -- so only the text `raytrace report` writes
// (and the pull-request comment it posts) is affected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets } from '../src/report.mjs';

// Built from parts, like the other redaction tests.
const PASSWORD = 'Tr0ub4dor3' + 'x';
const OTHER = 'S3cr3tP4ss' + 'w0rd';

test('a password glued to -u is masked, not only one after a space', () => {
  for (const [command, expected] of [
    [`curl -udeploy:${PASSWORD} https://api.internal/x`, 'curl -udeploy:[REDACTED] https://api.internal/x'],
    [`wget -uadmin:${OTHER} https://example.com/f`, 'wget -uadmin:[REDACTED] https://example.com/f'],
    [`curl -sS -udeploy:${PASSWORD} https://api.internal/x`, 'curl -sS -udeploy:[REDACTED] https://api.internal/x'],
  ]) {
    const { text, count } = redactSecrets(command);
    assert.ok(!text.includes(PASSWORD), `password still present: ${text}`);
    assert.ok(!text.includes(OTHER), `password still present: ${text}`);
    assert.equal(text, expected, command);
    assert.equal(count, 1, `counted once: ${command}`);
  }
});

// The spaced spellings keep working, and each still counts once.
test('the spaced spellings still mask and count once', () => {
  for (const [command, expected] of [
    [`curl -u deploy:${PASSWORD} https://api.internal/x`, 'curl -u deploy:[REDACTED] https://api.internal/x'],
    [`curl --user deploy:${PASSWORD} https://api.internal/x`, 'curl --user deploy:[REDACTED] https://api.internal/x'],
    [`curl --user="deploy:${PASSWORD}" https://api.internal/x`, 'curl --user="deploy:[REDACTED]" https://api.internal/x'],
  ]) {
    const { text, count } = redactSecrets(command);
    assert.equal(text, expected, command);
    assert.equal(count, 1, `counted once: ${command}`);
  }
});

// `-u` on anything but curl/wget names a user and a group, not a password, and
// a glued `-u` on the same line does not change that.
test('a glued -u on another program stays readable', () => {
  for (const command of [
    'docker run -u1000:1000 node:22 npm test',
    'docker exec -u0:0 app sh -c "make"',
  ]) {
    assert.equal(redactSecrets(command).text, command, command);
    assert.equal(redactSecrets(command).count, 0, command);
  }
});
