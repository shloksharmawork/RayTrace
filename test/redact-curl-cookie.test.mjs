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
  // `;`, `&` and a `\` continuation also appear inside quotes and between a
  // curl command's words, where they are not the end of the command. Reading
  // them as one left the cookie in the report.
  ['a ; inside a header value', `curl -H "Content-Type: application/json; charset=utf-8" -b "session=${SESSION}" https://x.dev`],
  ['a & inside a quoted URL', `curl "https://x.dev/a?p=1&q=2" -b "session=${SESSION}"`],
  ['a \\ continuation before the flag', `curl \\\n  -b "session=${SESSION}" https://x.dev`],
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

// A quote protects separators only when it opens a word and closes before the
// next newline. An apostrophe inside a word (don't) is text: reading it as an
// open quote carried the command state across lines, so the next line's
// program and subcommand no longer lined up.
const TOKEN = 'ghp_' + 'x'.repeat(24);
const APOSTROPHE_RUN = String.fromCharCode(39);

test('an unmatched apostrophe does not carry state to the next line', () => {
  const text = `# don${APOSTROPHE_RUN}t forget: gh needs auth\ngh secret set TOKEN --body ${TOKEN}`;
  const out = redact(text).text;
  assert.ok(!out.includes(TOKEN), out);
  assert.ok(out.includes('gh needs auth'), out);
});

test('an unmatched apostrophe does not mask the next line path', () => {
  const text = `# don${APOSTROPHE_RUN}t use sshpass here\nmkdir -p /srv/app`;
  assert.equal(redact(text).text, text);
});

test('a quoted cookie still holds its separators', () => {
  const text = `curl -H "Content-Type: application/json; charset=utf-8" -b "session=${SESSION}" https://x.dev`;
  assert.ok(!redact(text).text.includes(SESSION), redact(text).text);
});

// The quote-aware cookie pass must not change how the flag scan reads anything
// else: a JSON-wrapped tool call is still read as a bare command, so a `gh`
// seen before `&&` still owns its `secret` subcommand, and an apostrophe in a
// comment still does not reach the next line.
const GH_TOKEN = 'ghp_' + 'y'.repeat(24);

test('a JSON-wrapped gh secret set still masks its token', () => {
  const text = JSON.stringify({ command: `gh auth status && gh secret set TOKEN --body ${GH_TOKEN}` });
  const out = redact(text).text;
  assert.ok(!out.includes(GH_TOKEN), out);
});

test('a JSON-wrapped bash -lc gh secret set still masks its token', () => {
  const text = JSON.stringify({ command: `bash -lc "gh auth status && gh secret set TOKEN --body ${GH_TOKEN}"` });
  assert.ok(!redact(text).text.includes(GH_TOKEN), redact(text).text);
});


test('a JSON-wrapped cookie is still masked whole', () => {
  const text = JSON.stringify({ command: `curl -b "session=${SESSION}" https://x.dev` });
  const out = redact(text).text;
  assert.ok(!out.includes(SESSION), out);
  assert.ok(out.includes('[REDACTED:secret]'), out);
});

// A JSON-wrapped command carries its quotes as `\"`. The value ends at that
// closing quote, not at the end of the JSON string: reading past it swallowed
// the rest of the command into the secret.
for (const [name, tail] of [
  ['a query string', 'https://api.internal/x?a=b'],
  ['a second command', 'https://api.internal/x && rm -rf /var/build'],
]) {
  test(`a JSON-wrapped cookie stops before ${name}`, () => {
    const text = `{"command":"curl -b \\"session=${SESSION}\\" ${tail}"}`;
    const out = redact(text).text;
    assert.ok(!out.includes(SESSION), out);
    assert.ok(out.includes(tail), out);
  });
}
