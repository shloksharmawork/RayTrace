import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from './redact.mjs';

const PW = 'Xk9vQ2mLp7Rt4wZs';

// Commands whose secret sits right before a shell separator, with no space.
// The secret is masked, and the separator and the next command stay as typed:
// before this change `;`, `|` or `&` went into the mask with the secret, so
// `keytool -storepass X; echo ok` was stored as `keytool -storepass
// [REDACTED:secret] echo ok`, one command running `echo`.
const COMMANDS = [
  ['keytool -storepass', `keytool -list -keystore k.jks -storepass ${PW}`, 'secret'],
  ['zip -P', `zip -P ${PW} backup.zip db.sql`, 'secret'],
  ['7z -p (glued)', `7z a -p${PW} out.7z dir`, 'secret'],
  ['mysql -p (glued)', `mysql -u root -p${PW}`, 'secret'],
  ['smbclient -U user%pw', `smbclient //files/share -U deploy%${PW}`, 'secret'],
  ['gh secret set --body', `gh secret set API_KEY --body ${PW}`, 'secret'],
  ['twine upload -p', `twine upload -u __token__ -p ${PW}`, 'secret'],
  ['redis-cli -a', `redis-cli -h cache -a ${PW}`, 'secret'],
  ['vault login --token (spaced)', `vault login --token ${PW}`, 'secret'],
  ['--api-key (spaced)', `tool --api-key ${PW}`, 'secret'],
  ['--client-secret (spaced)', `tool --client-secret ${PW}`, 'secret'],
  ['curl -u user:pw', `curl -u bob:${PW}`, 'authorization'],
  ['curl --user=user:pw', `curl --user=bob:${PW}`, 'authorization'],
];
const SEPARATORS = [';', ' ;', '|', '||', '&&', '&'];

for (const [label, command, type] of COMMANDS) {
  for (const sep of SEPARATORS) {
    test(`${label}, then \`${sep.trim()}\`: the secret is masked, the next command kept`, () => {
      const input = `${command}${sep} echo done`;
      const expected = `${command.replace(PW, `[REDACTED:${type}]`)}${sep} echo done`;
      const { text, count } = redact(input);
      assert.equal(text, expected);
      assert.equal(count, 1);
    });
  }
}

// Only a separator that closes the word is trimmed. Observed commands are argv
// joined with spaces, so nothing shows whether a `;`, `|` or `&` inside a value
// belongs to the password; it is masked with the rest, as on main.
for (const [label, input, expected] of [
  ['mysqladmin --password …&…', 'mysqladmin --password Pa55&w0rdXyZ98 status', 'mysqladmin --password [REDACTED:secret] status'],
  ['curl -u user:…&…', 'curl -u bob:Pa55&w0rdXyZ98 https://x.dev', 'curl -u bob:[REDACTED:authorization] https://x.dev'],
  ['keytool -storepass …;…', 'keytool -list -storepass Pa55;w0rdXyZ98', 'keytool -list -storepass [REDACTED:secret]'],
]) {
  test(`a separator inside an unquoted password stays masked: ${label}`, () => {
    const { text, count } = redact(input);
    assert.equal(text, expected);
    assert.equal(count, 1);
    assert.ok(!text.includes('w0rdXyZ98'));
  });
}

test('a pipe glued on both sides is part of the value, so the secret never leaks', () => {
  assert.equal(
    redact(`curl -s --api-key ${PW}|jq .data`).text,
    'curl -s --api-key [REDACTED:secret] .data',
  );
  assert.equal(
    redact(`curl -u bob:${PW}|jq .`).text,
    'curl -u bob:[REDACTED:authorization] .',
  );
});

test('a separator at the very end of the text is trimmed as well', () => {
  assert.equal(redact(`keytool -storepass ${PW};`).text, 'keytool -storepass [REDACTED:secret];');
  assert.equal(redact(`curl -u bob:${PW}&`).text, 'curl -u bob:[REDACTED:authorization]&');
});

test('in a JSON-wrapped command the separator survives as well', () => {
  const input = JSON.stringify({ cmd: `keytool -storepass ${PW}; keytool -list` });
  assert.equal(redact(input).text, JSON.stringify({ cmd: 'keytool -storepass [REDACTED:secret]; keytool -list' }));
});

// Quoted, `;`, `|` and `&` are part of the password and are masked with it.
for (const [label, input, expected] of [
  ['keytool -storepass \'…;…\'', `keytool -storepass 'ab;${PW}' -list`, "keytool -storepass '[REDACTED:secret]' -list"],
  ['zip -P "…|…"', `zip -P "ab|${PW}" out.zip f`, 'zip -P "[REDACTED:secret]" out.zip f'],
  ['--api-key "…|…"', `tool --api-key "ab|${PW}" run`, 'tool --api-key "[REDACTED:secret]" run'],
  ['--token \'…&…\'', `tool --token 'ab&${PW}' run`, "tool --token '[REDACTED:secret]' run"],
  ['curl -u \'user:…&…\'', `curl -u 'bob:ab&${PW}' https://h`, "curl -u 'bob:[REDACTED:authorization]' https://h"],
  ['curl -u "user:…;…"', `curl -u "bob:ab;${PW}" https://h`, 'curl -u "bob:[REDACTED:authorization]" https://h'],
]) {
  test(`a quoted value keeps its separators inside the mask: ${label}`, () => {
    const { text } = redact(input);
    assert.equal(text, expected);
    assert.ok(!text.includes(PW));
  });
}

// What was already right stays right.
test('a separator after a space, and values with no separator, are unchanged', () => {
  assert.equal(redact(`keytool -storepass ${PW} ; ls`).text, 'keytool -storepass [REDACTED:secret] ; ls');
  assert.equal(redact(`zip -P ${PW} a.zip b`).text, 'zip -P [REDACTED:secret] a.zip b');
  assert.equal(redact(`git config github.token ${PW}; ls`).text, 'git config github.token [REDACTED:secret]; ls');
  assert.equal(redact('tool --token $GH_TOKEN; ls').text, 'tool --token $GH_TOKEN; ls');
  assert.equal(redact('ls -a; mkdir -p src&& cd src').text, 'ls -a; mkdir -p src&& cd src');
});

test('redacting the redacted text again changes nothing', () => {
  for (const [, command] of COMMANDS) {
    const once = redact(`${command}; ls | wc -l`).text;
    assert.deepEqual(redact(once), { text: once, count: 0, counts: {} });
  }
});
