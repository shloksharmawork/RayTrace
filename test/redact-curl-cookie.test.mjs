// `curl -b "session=…"` / `curl --cookie "session=…"` sends a cookie without a
// `Cookie:` header name, so the name-based rule had nothing to key on and both
// the stored trace and the public report comment kept the session value
// readable. `-b cookies.txt` is a file name and stays as it is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

// Built from parts, like the other redaction tests.
const SESSION = 'Tr0ub4dor3' + 'xQzSessionPw';

const MASKED = [
  ['-b with a name=value cookie', `curl -b "session=${SESSION}" https://api.internal/x`],
  ['--cookie with a name=value cookie', `curl --cookie "session=${SESSION}" https://api.internal/x`],
  ['-b with a two-cookie list', `curl -b "theme=dark; session=${SESSION}" https://api.internal/x`],
  ['-b= form', `curl -b=session=${SESSION} https://api.internal/x`],
];

for (const [name, command] of MASKED) {
  test(`masks a cookie sent with ${name}`, () => {
    const canonical = redact(command);
    assert.ok(!canonical.text.includes(SESSION), `canonical leaked: ${canonical.text}`);
    const report = redactSecrets(command);
    assert.ok(!report.text.includes(SESSION), `report leaked: ${report.text}`);
    assert.ok(report.text.includes('curl'), report.text);
  });
}

// A value is a credential whether or not it looks like a password, but a file
// name is not a cookie and a bare `$VAR` is a reference.
const READABLE = [
  ['a cookie file', 'curl -b cookies.txt https://api.internal/x'],
  ['a cookie file with --cookie', 'curl --cookie /tmp/jar.txt https://api.internal/x'],
  ['a cookie reference', 'curl -b "$SESSION" https://api.internal/x'],
  ['a plain page request', 'curl https://api.internal/x'],
  // `-b` on another program, and a curl command that ends before it does.
  ['git checkout -b on a curl line', 'curl -s https://x.dev && git checkout -b "feature/new-login"'],
  ['grep -B on a curl line', 'curl -s https://x.dev | grep -B "TypeError"'],
  ['a quoted jar path', 'curl -b "/tmp/cookiejar" https://x.dev'],
];

for (const [name, command] of READABLE) {
  test(`leaves ${name} readable`, () => {
    assert.equal(redact(command).text, command);
    assert.equal(redactSecrets(command).text, command);
  });
}

// `-b` is another program's flag too: only curl's sends a cookie.
test('leaves another program reading -b alone', () => {
  const command = 'babel -b source.js';
  assert.equal(redact(command).text, command);
  assert.equal(redactSecrets(command).text, command);
});
