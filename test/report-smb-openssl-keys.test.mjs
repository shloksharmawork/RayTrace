// Two shapes where the secret is not behind a flag that names a secret:
// Samba's `-U user%password` (the password rides inside the operand) and
// `openssl enc -k PASSWORD` / `-K HEX` (the key is the flag's value, but `-k`
// is not a secret word). The stored trace keeps a rule for each; `raytrace
// report` had half of one, so these went into the public pull-request comment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

// Built from parts, like the other redaction tests.
const SECRET = 'Tr0ub4dor3' + 'xQzLongerPw';

const MASKED = [
  ['smbclient -U user%password', `smbclient //h/share -U me%${SECRET}`],
  ['smbclient with a command after it', `smbclient //h/share -U me%${SECRET} -c ls`],
  ['rpcclient -U user%password', `rpcclient -U me%${SECRET} -c srvinfo h`],
  ['smbclient --user=user%password', `smbclient -L h --user=me%${SECRET}`],
  ['openssl enc -k', `openssl enc -aes-256-cbc -k ${SECRET} -in f -out f.enc`],
  ['openssl enc -k before the cipher flags', `openssl enc -k ${SECRET} -aes-256-cbc -in f`],
  ['openssl -K hex', 'openssl enc -aes-256-cbc -K 0123456789abcdef0123456789abcdef -in f'],
  // `-in` and `-out` take values, so the key is not always the first flag
  // after `enc`; and a quoted key holds spaces.
  ['openssl enc -k after -in/-out', `openssl enc -aes-256-cbc -in f -out f.enc -k ${SECRET}`],
  ['openssl enc -k quoted', `openssl enc -aes-256-cbc -k "${SECRET}" -in f -out f.enc`],
];

for (const [name, command] of MASKED) {
  test(`masks the password in ${name}`, () => {
    const canonical = redact(command);
    assert.ok(!canonical.text.includes(SECRET), `canonical leaked: ${canonical.text}`);
    if (SECRET === 'Tr0ub4dor3xQzLongerPw') {
      assert.ok(!canonical.text.includes('0123456789abcdef'), canonical.text);
    }
    const report = redactSecrets(command);
    assert.ok(!report.text.includes(SECRET), `report leaked: ${report.text}`);
    assert.ok(!report.text.includes('0123456789abcdef'), report.text);
  });
}

// The user and the command stay readable: they are the evidence.
test('keeps the Samba user and the openssl subcommand readable', () => {
  const smb = `smbclient //h/share -U deploy%${SECRET} -c ls`;
  for (const out of [redact(smb).text, redactSecrets(smb).text]) {
    assert.ok(out.includes('deploy%'), out);
    assert.ok(out.includes('smbclient //h/share'), out);
  }
  const enc = `openssl enc -aes-256-cbc -k ${SECRET} -in f`;
  for (const out of [redact(enc).text, redactSecrets(enc).text]) {
    assert.ok(out.includes('openssl enc -aes-256-cbc'), out);
    assert.ok(out.includes('-in f'), out);
  }
});

// A file operand, a reference and an unrelated `-U` are not secrets.
const READABLE = [
  ['smbclient without a password', 'smbclient //h/share -U me'],
  ['a domain-only user', 'smbclient //h/share -U DOMAIN/me'],
  ['a -U on another program', 'docker run -U me:pw img'],
  // `-u` is date's UTC flag and `-U` is another program's business: the Samba
  // rule is case-sensitive and anchored on a Samba program.
  ['date -u', 'date -u +%Y-%m-%dT%H:%M:%SZ'],
  ['a -U that is not Samba', 'docker run -e u=1 -U me%secret img'],
];

for (const [name, command] of READABLE) {
  test(`leaves ${name} readable`, () => {
    assert.equal(redact(command).text, command);
    assert.equal(redactSecrets(command).text, command);
  });
}

test('leaves an openssl key file and a reference readable', () => {
  for (const command of ['openssl enc -kfile /tmp/k -in f', 'openssl enc -aes-256-cbc -k $KEY -in f', 'openssl rand -hex 16']) {
    assert.equal(redact(command).text, command);
    assert.equal(redactSecrets(command).text, command);
  }
});
