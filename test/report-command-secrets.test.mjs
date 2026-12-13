// The pull-request report keeps its own pattern list, but a command whose
// secret the stored trace masks by its structure (a program's own password
// flag, or a secret given as an operand) was posted readable. The report now
// runs the trace's command rules first, so the two agree on these.
import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const PW = 'Xk9vQ2mLp7Rt4wZs';

// Each reached the report comment as typed before this change.
const COMMANDS = [
  `git config --global github.token ${PW}`,
  `git -C /repo config hub.oauthtoken ${PW}`,
  `rclone config update nas pass ${PW}`,
  `rclone config create backup s3 provider AWS secret_access_key ${PW}`,
  `htpasswd -b /etc/nginx/.htpasswd admin ${PW}`,
  `htpasswd -nb admin ${PW}`,
  `yarn config set npmAuthToken ${PW}`,
  `keytool -importkeystore -srcstorepass ${PW} -deststorepass ${PW}`,
  `jarsigner -storepass ${PW} app.jar alias`,
  `zip -P ${PW} backup.zip db.sql`,
  `7z a -p${PW} backup.7z db.sql`,
  `smbclient //files/share -U deploy%${PW}`,
  `twine upload -u __token__ -p ${PW} dist/*`,
  `az login -u bob -p ${PW}`,
  `sqlcmd -S db -U sa -P ${PW}`,
  `openssl enc -aes256 -k ${PW} -in a -out b`,
  `cd app && git config github.token ${PW} && git push`,
  JSON.stringify({ cmd: `htpasswd -b f admin ${PW}` }),
];

for (const command of COMMANDS) {
  test(`report masks what the trace masks: ${command.slice(0, 48)}`, () => {
    assert.ok(!redact(command).text.includes(PW), 'the trace redactor masks it');
    const out = redactSecrets(command);
    assert.ok(!out.text.includes(PW), out.text);
    assert.match(out.text, /\[REDACTED\]/);
    assert.doesNotMatch(out.text, /\[REDACTED:/, 'the report keeps its own marker');
  });
}

test('each secret is counted once, and the rest of the command stays', () => {
  assert.deepEqual(redactSecrets(`git config --global github.token ${PW}`), { text: 'git config --global github.token [REDACTED]', count: 1 });
  assert.deepEqual(redactSecrets(`smbclient //files/share -U deploy%${PW}`), { text: 'smbclient //files/share -U deploy%[REDACTED]', count: 1 });
  assert.equal(redactSecrets(`keytool -importkeystore -srcstorepass ${PW} -deststorepass ${PW}`).count, 2);
  // Already caught by a report pattern: still one.
  assert.equal(redactSecrets(`aws configure set aws_secret_access_key ${PW}`).count, 1);
  assert.equal(redactSecrets(`docker login -u bob -p ${PW}`).count, 1);
});

for (const command of [
  'mkdir -p src/components',
  'git add -p src/index.ts',
  'git config --global user.email ada@example.com',
  'git config --get github.token',
  'zip -r site.zip public',
  'docker run -p 8080:80 nginx',
  'htpasswd -b f admin $ADMIN_PASSWORD',
  'smbclient //files/share -U deploy',
]) {
  test(`report leaves alone: ${command}`, () => {
    assert.deepEqual(redactSecrets(command), { text: command, count: 0 });
  });
}

test('reporting twice changes nothing and counts nothing', () => {
  for (const command of COMMANDS) {
    const once = redactSecrets(command);
    assert.deepEqual(redactSecrets(once.text), { text: once.text, count: 0 });
  }
});
