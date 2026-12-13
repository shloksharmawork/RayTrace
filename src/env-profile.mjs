// `raytrace env-profile`: manage encrypted org-scoped Env Profiles on RayTrace cloud.
// Secrets live in the control plane, are injected only at command/shell exec time,
// and are scrubbed from recorded traces and command output.
import { readFileSync } from 'node:fs';
import { call } from './api.mjs';
import { ask, askSecret, confirm, interactive } from './prompt.mjs';

const say = (line = '') => console.log(line);
const JSON_HEADERS = { 'content-type': 'application/json' };
const PROFILE_ID = /^envp-[a-f0-9]{32}$/;
// Assignment to __proto__ on an ordinary object does not create a variable.
const setVariable = (vars, key, value) => Object.defineProperty(vars, key, { value, enumerable: true, configurable: true, writable: true });

/** Parses KEY=VALUE lines from a .env-style file (ignores blank lines and # comments). */
export function parseEnvFile(text) {
  const vars = {};
  let lineNumber = 0;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    lineNumber += 1;
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) throw new Error(`Invalid env line ${lineNumber} (expected KEY=VALUE).`);
    const key = stripped.slice(0, eq).trim();
    if (!key) throw new Error(`Invalid env line ${lineNumber} (expected KEY=VALUE).`);
    let value = stripped.slice(eq + 1);
    // A value is quoted only when it *opens* with a quote, and then the same
    // quote must close it before an optional comment. The old check also unquoted a value that merely
    // ended with one, so `KEY="` — a single character, where startsWith and
    // endsWith are both true — was swallowed into an empty string instead of
    // a visible mistake. Only a value that opens with a quote can be malformed
    // by a quote, so only that case is an error: a quote appearing later is
    // ordinary text (`GREETING=say "hi"`, and generated tokens that end in one).
    const quote = value.charAt(0);
    if (quote === '"' || quote === "'") {
      const match = value.endsWith(quote) && value.length >= 2
        ? value.slice(1, -1)
        : value.match(/^(["'])(.*?)\1\s+#.*$/)?.[2];
      if (match === undefined) {
        // Name the line, not the value: this message is printed, and the
        // value is a secret.
        throw new Error(`Invalid env line (unbalanced quote around the value of ${key}): line ${lineNumber} of the file does not close it`);
      }
      value = match;
    } else value = value.replace(/\s+#.*$/, '');
    setVariable(vars, key, value);
  }
  return vars;
}

/** Parses repeated `--var KEY=VALUE` flags into `{KEY: VALUE}`. */
export function parseVarPairs(pairs = []) {
  const vars = {};
  for (const pair of pairs) {
    const eq = String(pair).indexOf('=');
    if (eq <= 0) throw new Error('Invalid --var (expected KEY=VALUE).');
    const key = String(pair).slice(0, eq).trim();
    if (!key) throw new Error('Invalid --var (expected KEY=VALUE).');
    setVariable(vars, key, pair.slice(eq + 1));
  }
  return vars;
}

export async function listEnvProfiles() {
  const res = await call('GET', '/v1/env-profiles');
  const profiles = res.profiles || [];
  if (!profiles.length) {
    say('No env profiles yet. Create one: raytrace env-profile create <name> --from-file .env');
    return;
  }
  for (const p of profiles) {
    const access = p.member_usable ? 'members' : 'admins-only';
    const keys = (p.keys || []).length ? p.keys.join(', ') : '(empty)';
    say(`${p.id}  ${p.name.padEnd(20)}  ${access.padEnd(11)}  ${p.key_count} var${p.key_count === 1 ? '' : 's'}  [${keys}]`);
  }
}

export async function createEnvProfile(name, flags = {}) {
  if (!name) throw new Error('Usage: raytrace env-profile create <name> [--from-file <path>] [--var KEY=VALUE ...] [--description <text>] [--admin-only]');
  let variables = {};
  if (flags['from-file']) {
    variables = { ...variables, ...parseEnvFile(readFileSync(flags['from-file'], 'utf8')) };
  }
  if (flags.var?.length) {
    variables = { ...variables, ...parseVarPairs(flags.var) };
  }
  if (!Object.keys(variables).length && interactive()) {
    say('Enter variables (blank key name to finish; values are not echoed):');
    while (true) {
      const key = (await ask('  KEY (blank to finish): ')).trim();
      if (!key) break;
      const value = await askSecret(`  Value for ${key}: `);
      setVariable(variables, key, value);
    }
  }
  const created = await call('POST', '/v1/env-profiles', {
    headers: JSON_HEADERS,
    body: JSON.stringify({
      name,
      description: flags.description || '',
      member_usable: !flags['admin-only'],
      variables,
    }),
  });
  say(`Created env profile ${created.name} (${created.id}) with ${created.key_count} variable${created.key_count === 1 ? '' : 's'}.`);
  say('Values are encrypted at rest and scrubbed from recorded traces and command output.');
}

async function resolveProfileId(ref) {
  if (PROFILE_ID.test(ref)) return ref;
  const res = await call('GET', '/v1/env-profiles');
  const match = (res.profiles || []).find((p) => p.name.toLowerCase() === ref.toLowerCase());
  if (!match) throw new Error(`Env profile "${ref}" was not found. List available profiles: raytrace env-profile list`);
  return match.id;
}

export async function updateEnvProfile(ref, flags = {}) {
  const usage = 'Usage: raytrace env-profile update <id-or-name> [--set KEY=VALUE ...] [--unset KEY ...] [--from-file <path>] [--description <text>] [--admin-only | --member-usable]';
  if (!ref) {
    const err = new Error(usage);
    err.exitCode = 2;
    throw err;
  }
  if (flags['admin-only'] && flags['member-usable']) {
    const err = new Error('Pick one: --admin-only or --member-usable.');
    err.exitCode = 2;
    throw err;
  }
  let setVars = {};
  if (flags['from-file']) {
    setVars = { ...setVars, ...parseEnvFile(readFileSync(flags['from-file'], 'utf8')) };
  }
  if (flags.set?.length) {
    setVars = { ...setVars, ...parseVarPairs(flags.set) };
  }
  const unsetKeys = (flags.unset || []).map((k) => String(k).trim()).filter(Boolean);
  const body = {};
  if (Object.keys(setVars).length) body.set = setVars;
  if (unsetKeys.length) body.unset = unsetKeys;
  if (flags.description !== undefined) body.description = flags.description;
  if (flags['admin-only']) body.member_usable = false;
  else if (flags['member-usable']) body.member_usable = true;
  if (!Object.keys(body).length) {
    const err = new Error(`Nothing to update.\n${usage}`);
    err.exitCode = 2;
    throw err;
  }
  const id = await resolveProfileId(ref);
  const updated = await call('PUT', `/v1/env-profiles/${id}`, {
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
  const access = updated.member_usable ? 'members' : 'admins-only';
  say(`Updated env profile ${updated.name} (${updated.id}): ${updated.key_count} var${updated.key_count === 1 ? '' : 's'} · ${access}.`);
  say('Changes take effect immediately for new shells and commands.');
}

export async function deleteEnvProfile(ref, flags = {}) {
  if (!ref) throw new Error('Usage: raytrace env-profile delete <id-or-name> [--yes]');
  const id = await resolveProfileId(ref);
  if (!flags.yes) {
    if (!interactive()) throw new Error('Pass --yes to delete an env profile without a prompt.');
    if (!(await confirm(`Delete env profile ${ref} (${id})? Any sandboxes using it will be detached.`, false))) {
      say('Not deleted.');
      return;
    }
  }
  const result = await call('DELETE', `/v1/env-profiles/${id}`);
  say(`Deleted env profile ${id}${result.detached_sandboxes ? ` (detached from ${result.detached_sandboxes} sandbox${result.detached_sandboxes === 1 ? '' : 'es'})` : ''}.`);
}
