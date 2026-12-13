// A passphrase handed to a tool on the command line: `gpg --passphrase`,
// `ssh-keygen -N`, `htpasswd -b`. These tools name the secret by a flag or an
// operand the name-based rule cannot key on (`--passphrase` is not `password`,
// and htpasswd's password is the word after a user, not a flag's value), so
// both the stored trace and the public report comment kept them readable.
//
// `http -a user:password` and `ab -A user:password` are the same leak with a
// colon: the user name is evidence, the part after it is the password.
import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

// Built from parts, like the other redaction tests.
const PASSWORD = 'Tr0ub4dor3' + 'xQzLongerPw';

// [name, command with {PW} where the password goes]
const MASKED = [
  ['gpg --passphrase', `gpg --batch --passphrase {PW} -c f`],
  ['gpg --passphrase after another flag', `gpg -c --passphrase {PW} f`],
  ['gpg --passphrase last', `gpg --symmetric --passphrase {PW} f`],
  ['ssh-keygen -N', `ssh-keygen -N {PW} -f /tmp/k -t ed25519`],
  ['ssh-keygen -N last', `ssh-keygen -f /tmp/k -t ed25519 -N {PW}`],
  ['htpasswd -b', `htpasswd -b /etc/nginx/.htpasswd admin {PW}`],
  ['htpasswd -Bbn', `htpasswd -Bbn admin {PW}`],
  ['http -a user:password', `http -a me:{PW} POST https://api.internal/x`],
  ['http --auth user:password', `http --auth me:{PW} GET https://api.internal/x`],
  ['ab -A user:password', `ab -A me:{PW} -n 10 https://api.internal/`],
  // `--passphrase=VALUE` glues the value to the flag, and a passphrase can
  // hold spaces: the quoted form has to read to its closing quote.
  ['--passphrase=VALUE', `gpg --passphrase=${PASSWORD} -c notes.txt`],
  ['a quoted passphrase with spaces', 'gpg --passphrase="correct horse battery" -c notes.txt'],
  ['a quoted ssh-keygen passphrase', 'ssh-keygen -N "correct horse battery" -f /tmp/k'],

];

for (const [name, template] of MASKED) {
  test(`masks a password given to ${name}`, () => {
    const command = template.replace('{PW}', PASSWORD);
    const canonical = redact(command);
    assert.ok(!canonical.text.includes(PASSWORD), `canonical leaked: ${canonical.text}`);
    const report = redactSecrets(command);
    assert.ok(!report.text.includes(PASSWORD), `report leaked: ${report.text}`);
  });
}

// The user name in `-a me:PASSWORD` stays: it is what the command was for.
test('keeps the user name of an httpie and ab credential readable', () => {
  const command = `http -a deploy:${PASSWORD} POST https://api.internal/x`;
  assert.ok(redact(command).text.includes('deploy:'), redact(command).text);
  assert.ok(redactSecrets(command).text.includes('deploy:'), redactSecrets(command).text);
});

// What it masks, it must not widen: a file, an empty passphrase, a reference,
// and the same flags on programs that mean something else by them.
const READABLE = [
  ['--passphrase-file', 'gpg --batch --passphrase-file /tmp/p -c f'],
  ['an empty -N', 'ssh-keygen -N "" -f /tmp/k'],
  ['a $VAR', 'gpg --batch --passphrase $GPG_PASS -c f'],
  ['htpasswd without -b', 'htpasswd -n admin'],
  // `-B` is bcrypt and takes no password, so `deployuser` is the user, not a
  // secret; the report pattern carried an `i` flag and read `-B` as `-b`.
  ['htpasswd -B (bcrypt)', 'htpasswd -c -B /etc/nginx/.htpasswd deployuser'],
  ['ab without -A', 'ab -n 10 https://api.internal/'],
  ['a -p directory flag', 'mkdir -p src/components'],
  ['git add -p', 'git add -p src/index.ts'],
  // -N and --passphrase mean something else on other programs. The report
  // pattern is anchored on the command that owns the flag, so these stay.
  ['grep -n', 'grep -n handleRequest src/app.js'],
  ['kubectl -n namespace', 'kubectl get pods -n kube-system'],
  ['curl -N (no buffering)', 'curl -N https://api.internal/events'],
  ['ssh -N (no remote command)', 'ssh -N deploy@bastion.internal'],
  // `-a` is a path for cp and rsync, and a URL later on the line must not make
  // it look like a credential: the rule anchors on http/ab in the same segment.
  ['docker cp -a next to a curl', 'docker cp -a web:/var/log/app ./logs && curl https://api.internal/done'],
  ['rsync -a next to a URL', 'rsync -a backup:/srv/data/ ./data && curl https://api.internal/x'],
  // `https` in a URL is not httpie the program: -A after it is curl's, and a
  // quoted `$VAR` is a shell reference.
  ['curl -A after a bare URL', 'curl https://api.internal -A scraper:2.1'],
  ['a quoted passphrase reference', 'gpg --passphrase "$GPG_PASS" -c notes.txt'],
];

for (const [name, command] of READABLE) {
  test(`leaves ${name} readable`, () => {
    assert.equal(redact(command).text, command);
    assert.equal(redactSecrets(command).text, command);
  });
}
