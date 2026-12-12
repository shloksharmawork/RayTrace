// A secret written into a cloud secret store is named by a flag that says
// "value", not "password": `az keyvault secret set --value`,
// `aws ssm put-parameter --value`, `aws secretsmanager create-secret
// --secret-string`. `raytrace report` keys on the name and ran past all of
// them, so the value went into the public pull-request comment while the
// stored trace kept it. `dotnet user-secrets set KEY VALUE` is the same shape
// with an operand: the key names a setting, not the secret.
import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

// Built from parts, like the other redaction tests.
const SECRET = 'Tr0ub4dor3' + 'xQzLongerPw';

const MASKED = [
  ['az keyvault secret set --value', `az keyvault secret set --vault-name kv --name db --value ${SECRET}`],
  ['az keyvault secret set --value=', `az keyvault secret set --vault-name kv --name db --value=${SECRET}`],
  ['aws ssm put-parameter --value', `aws ssm put-parameter --name /db/pw --value ${SECRET} --type SecureString`],
  ['aws secretsmanager --secret-string', `aws secretsmanager create-secret --name db --secret-string ${SECRET}`],
  ['dotnet user-secrets set', `dotnet user-secrets set db ${SECRET}`],
  ['dotnet user-secrets set, quoted key', `dotnet user-secrets set "db:pass" ${SECRET}`],
  // The key is one word, so a flag after the value must not shift the mask
  // onto it and leave the secret in place.
  ['user-secrets set with --project after', `dotnet user-secrets set ApiKey ${SECRET} --project ./src/Api`],
  ['user-secrets set with a redirect', `dotnet user-secrets set ApiKey ${SECRET} >/dev/null`],
  // A quoted value holds spaces; masking to the first one would leak the rest.
  ['a quoted value with a space', `az keyvault secret set --vault-name kv --name db --value "correct horse battery"`],
];

for (const [name, command] of MASKED) {
  test(`masks the value written by ${name}`, () => {
    const canonical = redact(command);
    assert.ok(!canonical.text.includes(SECRET), `canonical leaked: ${canonical.text}`);
    const report = redactSecrets(command);
    assert.ok(!report.text.includes(SECRET), `report leaked: ${report.text}`);
  });
}

// The command stays evidence: the store, the key and the type are readable.
test('keeps the store and the key readable', () => {
  const command = `az keyvault secret set --vault-name kv --name db --value ${SECRET}`;
  for (const out of [redact(command).text, redactSecrets(command).text]) {
    assert.ok(out.includes('--vault-name kv --name db'), out);
    assert.ok(out.includes('--value '), out);
  }
});

// What it masks, it must not widen: a read of the same store, a reference, a
// file operand, and a flag that merely looks like the write.
const READABLE = [
  ['a parameter read', 'aws ssm get-parameter --name /db/pw --with-decryption'],
  ['a keyvault show', 'az keyvault secret show --name db --vault-name kv'],
  ['a get-secret-value', 'aws secretsmanager get-secret-value --secret-id db'],
  ['a $VAR', `aws ssm put-parameter --name /db/pw --value $SSM_PW --type SecureString`],
  ['a file operand', `az keyvault secret set --vault-name kv --name db --value @/tmp/pw.txt`],
  ['user-secrets list', 'dotnet user-secrets list'],
  ['a $VAR to user-secrets', 'dotnet user-secrets set db $DB_PASS'],
];

for (const [name, command] of READABLE) {
  test(`leaves ${name} readable`, () => {
    assert.equal(redact(command).text, command);
    assert.equal(redactSecrets(command).text, command);
  });
}
