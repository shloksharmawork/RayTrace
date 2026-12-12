// Some commands write a secret on the command line behind a flag whose name
// says nothing about being one: `_authToken` is named by the registry it
// belongs to, `gh secret set` calls the value a body. The report scanner keeps
// a value when the flag's name does not look like a secret, so these reached
// the exports and the pull-request comment `raytrace report` posts readable.
// The stored trace masks them (proxy/redact.mjs keeps a per-command rule for
// each), so only the report text was affected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets } from '../src/report.mjs';

const TOKEN = 'npm_Tr0ub4dor3' + 'xYz12';
const PASSWORD = 'Tr0ub4dor3' + 'x';
const GH = 'S3cr3tP4ss' + 'w0rd';

test('a secret behind a flag whose name does not say so is masked', () => {
  for (const [command, expected] of [
    [`npm config set //registry.npmjs.org/:_authToken ${TOKEN}`, 'npm config set //registry.npmjs.org/:_authToken [REDACTED]'],
    [`redis-cli --pass ${PASSWORD} ping`, 'redis-cli --pass [REDACTED] ping'],
    [`gh secret set NPM_TOKEN --body ${GH}`, 'gh secret set NPM_TOKEN --body [REDACTED]'],
    [`gh variable set X --body ${GH}`, 'gh variable set X --body [REDACTED]'],
  ]) {
    const { text } = redactSecrets(command);
    for (const secret of [TOKEN, PASSWORD, GH]) assert.ok(!text.includes(secret), `leaked: ${text}`);
    assert.equal(text, expected, command);
  }
});

// The names these flags share with ordinary uses stay readable, so the new
// rule cannot eat a script name or a prose word.
test('ordinary uses of the same words stay readable', () => {
  for (const command of [
    'gh release create v1.0.0 --notes-file notes.md',
    'gh pr create --body "Fix the redactor"',
    'aws ec2 run-instances --body-file in.json',
    'openssl enc -k file.key -in a -out b',
    'sort -k 2 -t , data.csv',
  ]) {
    assert.equal(redactSecrets(command).text, command, command);
  }
});
