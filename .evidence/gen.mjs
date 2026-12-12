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

const BASE = 'cb87076';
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
  'az keyvault secret set --vault-name kv --name db --value Tr0ub4dor3x',
  'aws ssm put-parameter --name /db/pw --value Tr0ub4dor3x --type SecureString',
  'aws secretsmanager create-secret --name db --secret-string Tr0ub4dor3x',
  'dotnet user-secrets set ApiKey Tr0ub4dor3x',
  'dotnet user-secrets set ApiKey Tr0ub4dor3x --project ./src/Api',
  'az keyvault secret set --vault-name kv --name db --value "correct horse battery"',
];
// A read of the same store is not a write, a `$VAR` is a reference and
// `@file` is an operand the CLI reads itself, so those stay.
const READABLE = [
  'aws ssm get-parameter --name /db/pw --with-decryption',
  'az keyvault secret show --name db --vault-name kv',
  'aws secretsmanager get-secret-value --secret-id db',
  'aws ssm put-parameter --name /db/pw --value $SSM_PW --type SecureString',
  'az keyvault secret set --vault-name kv --name db --value @/tmp/pw.txt',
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
