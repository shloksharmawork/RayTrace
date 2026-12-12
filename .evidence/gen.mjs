// Renders a PR's Before/After evidence by running the report redactor from two
// revisions of src/report.mjs side by side:
//   BASE   the commit the branch is based on (696b197) -- what the PR fixes
//   FIXED  the branch's working tree -- what it does now
// Each command is redacted by both and the result is verified against the
// text the evidence files claim, so a PNG can never show a result the code
// does not produce.
//
//   node .evidence/gen.mjs          -> writes before.txt and after.txt
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE = '696b197';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Only what the report redactor needs: the module's own imports are stubbed.
const STUBS = {
  'paths.mjs': "export const paths = new Proxy({}, { get: () => '' });\n",
  'api.mjs': 'export const call = async () => ({});\n',
  'claim-warnings.mjs': 'export const claimWarnings = () => [];\n',
  'text-safe.mjs': 'export const safeOneLine = (s) => s;\n',
};

/** Commands the evidence shows mask, and commands it shows stay readable. */
const MASKED = [
  'smbclient //h/share -U me%Tr0ub4dor3x -c ls',
  'rpcclient -U me%Tr0ub4dor3x -c srvinfo h',
  'openssl enc -aes-256-cbc -k Tr0ub4dor3x -in f -out f.enc',
  'openssl enc -aes-256-cbc -in f -out f.enc -k Tr0ub4dor3x',
  'openssl enc -aes-256-cbc -k "correct horse battery" -in f -out f.enc',
];
// `-u` is date's UTC flag, `-kfile` is a path, a `$KEY` is a reference and a
// `-U` that is not Samba's carries no Samba password.
const READABLE = [
  'date -u +%Y-%m-%dT%H:%M:%SZ',
  'smbclient //h/share -U me',
  'smbclient //h/share -U DOMAIN/me',
  'docker run -U me:pw img',
  'openssl enc -kfile /tmp/k -in f',
  'openssl enc -aes-256-cbc -k $KEY -in f',
  'openssl rand -hex 16',
];

const dir = mkdtempSync(join(tmpdir(), 'evidence-'));
let failed = 0;
try {
  for (const [name, source] of [
    ['before', execFileSync('git', ['show', `${BASE}:src/report.mjs`], { cwd: root, encoding: 'utf8' })],
    ['after', execFileSync('git', ['show', `HEAD:src/report.mjs`], { cwd: root, encoding: 'utf8' })],
  ]) {
    writeFileSync(join(dir, `r-${name}.mjs`), source);
  }
  // The working tree may be ahead of HEAD while a change is being written.
  const dirty = execFileSync('git', ['diff', '--name-only', 'src/report.mjs'], { cwd: root, encoding: 'utf8' }).trim();
  if (dirty) cpSync(join(root, 'src/report.mjs'), join(dir, 'r-after.mjs'));
  const work = join(dir, 'src');
  mkdirSync(work, { recursive: true });
  for (const [file, body] of Object.entries(STUBS)) writeFileSync(join(work, file), body);
  cpSync(join(dir, 'r-before.mjs'), join(work, 'before.mjs'));
  cpSync(join(dir, 'r-after.mjs'), join(work, 'after.mjs'));

  const before = await import(pathToFileURL(join(work, 'before.mjs')).href);
  const after = await import(pathToFileURL(join(work, 'after.mjs')).href);

  const lines = { before: [], after: [] };
  for (const [label, list, wantMasked] of [['MASKED', MASKED, true], ['READABLE', READABLE, false]]) {
    for (const command of list) {
      for (const side of ['before', 'after']) {
        const out = (side === 'before' ? before : after).redactSecrets(command).text;
        const masked = out !== command;
        const wrong = side === 'after' && masked !== wantMasked;
        if (wrong) { failed += 1; console.error(`  WRONG (${side}, ${label}): ${command}\n    -> ${out}`); }
      }
    }
  }
  for (const command of MASKED) {
    lines.before.push(`$ ${command}`, `  -> ${before.redactSecrets(command).text}${before.redactSecrets(command).text === command ? '   LEAK' : ''}`);
    lines.after.push(`$ ${command}`, `  -> ${after.redactSecrets(command).text}`);
  }
  for (const command of READABLE) {
    lines.before.push(`$ ${command}`);
    lines.after.push(`$ ${command}`, `  -> ${after.redactSecrets(command).text === command ? command : after.redactSecrets(command).text}`);
  }
  writeFileSync(join(root, '.evidence', 'before.txt'), `${lines.before.join('\n')}\n`);
  writeFileSync(join(root, '.evidence', 'after.txt'), `${lines.after.join('\n')}\n`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
if (failed) { console.error(`${failed} case(s) do not match the evidence`); process.exit(1); }
console.log(`OK: ${MASKED.length} masked, ${READABLE.length} readable`);
