/**
 * File access policy (`.raytrace/files.yaml`), issue #177.
 *
 * This module is the shared, dependency-free core for the policy format and
 * the canonical matcher. A match returns `allow`, `warn`, or `deny`; this
 * module decides nothing further. The dashboard and `raytrace report` use it
 * to report recorded file operations, and the local sandbox turns its answers
 * into hook refusals, host locks, and pack exclusions (file-policy-enforce.mjs).
 *
 * A policy is ordered. The first matching rule wins, so a narrow `allow` can
 * sit above a broad `deny`. Built-in defaults are evaluated after user rules
 * (unless `use_defaults: false`), then `outside_workspace`, then
 * `default_action`.
 *
 * Paths are canonicalized before matching: `~` / `$HOME` expansion, `.` / `..`
 * resolution, and symlink resolution (including a dangling symlink or a
 * symlink whose target does not exist yet) so traversal tricks cannot slip
 * past a rule.
 */
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, posix, relative, resolve, sep } from 'node:path';

export const VALID_ACTIONS = new Set(['allow', 'warn', 'deny']);
export const VALID_OPERATIONS = new Set(['read', 'write', 'delete', 'execute', 'access']);

/** Sandbox paths are virtual: on macOS `/home` is a firmlink, so resolving
 * them through the host's filesystem would turn `/home/node` into
 * `/System/Volumes/Data/home/node`. They stay lexical wherever they appear. */
export const SANDBOX_HOME_PATH = '/home/node';
export const SANDBOX_WORKSPACE_PATH = '/workspace';

const DEFAULT_OUTSIDE_ACTION = 'warn';
const DEFAULT_ACTION = 'allow';
const MAX_GLOB_EXPANSIONS = 64;
const MAX_VIOLATIONS = 50;
const GLOB_CACHE_LIMIT = 500;

/** Built-in rules. User rules are evaluated first, so a project can allow a
 * template such as an .env.example file above the default .env warning. */
export const DEFAULT_RULES = Object.freeze([
  {
    pattern: '~/.ssh/**',
    action: 'deny',
    source: 'default',
    reason: 'SSH keys and configuration are denied by default',
  },
  {
    pattern: '~/.aws/**',
    action: 'deny',
    source: 'default',
    reason: 'AWS credentials and configuration are denied by default',
  },
  {
    pattern: '**/.env*',
    action: 'warn',
    source: 'default',
    reason: 'Environment files can hold secrets',
  },
]);

export class FilePolicyError extends Error {
  constructor(message, options = undefined) {
    super(message, options);
    this.name = 'FilePolicyError';
  }
}

// ---------------------------------------------------------------------------
// Small YAML subset
//
// The policy file is intentionally simple: top-level scalars, a `rules` list
// of maps, quoted or plain scalars, inline arrays, comments. A full YAML
// implementation would be a dependency for no benefit, and a strict parser
// catches a typo instead of silently ignoring a rule.
// ---------------------------------------------------------------------------

function stripComment(text) {
  let quote = null;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'" && text[index + 1] === "'") { index += 1; continue; }
      if (char === "'") quote = null;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '#' && (index === 0 || /\s/.test(text[index - 1]))) return text.slice(0, index);
  }
  return text;
}

function splitKeyValue(text) {
  let quote = null;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'" && text[index + 1] === "'") { index += 1; continue; }
      if (char === "'") quote = null;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === ':') return [text.slice(0, index).trim(), text.slice(index + 1).trim()];
  }
  return null;
}

function unquote(text) {
  const value = String(text ?? '').trim();
  if (value.startsWith('"') || value.startsWith("'")) {
    const quote = value[0];
    let closed = false;
    for (let i = 1; i < value.length; i += 1) {
      if (quote === '"' && value[i] === '\\') { i += 1; continue; }
      if (value[i] !== quote) continue;
      if (quote === "'" && value[i + 1] === "'") { i += 1; continue; }
      if (i !== value.length - 1) throw new FilePolicyError('Unexpected text after quoted policy value.');
      closed = true;
      break;
    }
    if (!closed) throw new FilePolicyError('Unterminated quoted policy value.');
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\nrt])/g, (_, escaped) => (
      escaped === 'n' ? '\n' : escaped === 'r' ? '\r' : escaped === 't' ? '\t' : escaped
    ));
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function splitInlineList(text) {
  const body = text.slice(1, -1).trim();
  if (!body) return [];
  const parts = [];
  let quote = null;
  let escaped = false;
  let start = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'" && body[index + 1] === "'") { index += 1; continue; }
      if (char === "'") quote = null;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === ',') { parts.push(body.slice(start, index).trim()); start = index + 1; }
  }
  if (quote) throw new FilePolicyError('Unterminated quoted policy list item.');
  parts.push(body.slice(start).trim());
  return parts.filter(Boolean).map(unquote);
}

function parseScalar(text) {
  const value = String(text ?? '').trim();
  if (!value) return null;
  if (value.startsWith('[') && value.endsWith(']')) return splitInlineList(value);
  if (value.startsWith('"') || value.startsWith("'")) return unquote(value);
  if (/^(?:true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  if (/^(?:null|~)$/i.test(value)) return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  return value;
}

function tokenizePolicyYaml(text) {
  const lines = [];
  String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/).forEach((raw, index) => {
    if (!raw.trim() || raw.trimStart().startsWith('#')) return;
    if (/^\s*\t/.test(raw)) throw new FilePolicyError(`Tabs are not supported for indentation (line ${index + 1}).`);
    const withoutComment = stripComment(raw).replace(/\s+$/, '');
    if (!withoutComment.trim()) return;
    const indent = withoutComment.match(/^ */)[0].length;
    lines.push({ indent, text: withoutComment.slice(indent), lineNo: index + 1 });
  });
  return lines;
}

function parsePolicyDocument(text) {
  const lines = tokenizePolicyYaml(text);
  if (!lines.length) return {};
  const baseIndent = lines[0].indent;
  const doc = {};
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (line.indent !== baseIndent) {
      throw new FilePolicyError(`Unexpected indentation on line ${line.lineNo}.`);
    }
    if (line.text.startsWith('-')) {
      throw new FilePolicyError(`A list item is only allowed under "rules" (line ${line.lineNo}).`);
    }
    const pair = splitKeyValue(line.text);
    if (!pair) throw new FilePolicyError(`Expected "key: value" on line ${line.lineNo}.`);
    const [rawKey, rawValue] = pair;
    const key = unquote(rawKey);
    if (Object.hasOwn(doc, key)) throw new FilePolicyError(`Duplicate key "${key}" on line ${line.lineNo}.`);
    if (key === 'rules') {
      if (rawValue && rawValue !== '[]') {
        throw new FilePolicyError(`"rules" must be a block list or [] (line ${line.lineNo}).`);
      }
      if (rawValue === '[]') { doc.rules = []; index += 1; continue; }
      const [rules, next] = parseRules(lines, index + 1, baseIndent);
      doc.rules = rules;
      index = next;
      continue;
    }
    if (!rawValue) throw new FilePolicyError(`"${key}" needs a value on line ${line.lineNo}.`);
    doc[key] = parseScalar(rawValue);
    index += 1;
  }
  return doc;
}

function parseRules(lines, start, baseIndent) {
  const rules = [];
  let index = start;
  // YAML lets the "-" items sit at the same indent as "rules:" itself
  // (`rules:\n- pattern: ...`), and many editors and formatters write it that
  // way. The first item sets the list's indent; every item must use it.
  const listIndent = lines[start]?.indent;
  while (index < lines.length) {
    const line = lines[index];
    if (line.indent < baseIndent) break;
    if (line.indent === baseIndent && !(listIndent === baseIndent && line.text.startsWith('-'))) break;
    if (line.indent !== listIndent) {
      throw new FilePolicyError(`Unexpected indentation on line ${line.lineNo}; rules in one list need the same indent.`);
    }
    if (!line.text.startsWith('-')) {
      throw new FilePolicyError(`Expected a "-" rule on line ${line.lineNo}.`);
    }
    const itemIndent = line.indent;
    const first = line.text.slice(1).trim();
    const rule = {};
    if (first) {
      if (first.startsWith('{')) {
        throw new FilePolicyError(`Inline rule maps are not supported (line ${line.lineNo}); use one key per line.`);
      }
      const pair = splitKeyValue(first);
      if (!pair) throw new FilePolicyError(`Expected "key: value" after "-" on line ${line.lineNo}.`);
      rule[unquote(pair[0])] = parseScalar(pair[1]);
    }
    index += 1;
    while (index < lines.length) {
      const next = lines[index];
      if (next.indent <= itemIndent) break;
      if (next.text.startsWith('-')) break;
      const pair = splitKeyValue(next.text);
      if (!pair) throw new FilePolicyError(`Expected "key: value" on line ${next.lineNo}.`);
      const key = unquote(pair[0]);
      if (Object.hasOwn(rule, key)) throw new FilePolicyError(`Duplicate rule key "${key}" on line ${next.lineNo}.`);
      rule[key] = parseScalar(pair[1]);
      index += 1;
    }
    rules.push(rule);
  }
  return [rules, index];
}

function normalizeOperation(value) {
  const op = String(value ?? '').trim().toLowerCase();
  if (!op) return null;
  if (op === 'all' || op === 'any') return 'access';
  const aliases = {
    read: 'read', open: 'read', view: 'read', cat: 'read', load: 'read',
    write: 'write', edit: 'write', create: 'write', modify: 'write', rename: 'write', move: 'write',
    chmod: 'write', chown: 'write', permissions: 'write', truncate: 'write',
    delete: 'delete', remove: 'delete', rm: 'delete', unlink: 'delete', rmdir: 'delete',
    execute: 'execute', exec: 'execute', run: 'execute',
    access: 'access', stat: 'access', list: 'access', metadata: 'access',
  };
  const normalized = aliases[op];
  if (!normalized) throw new FilePolicyError(`Unknown operation "${value}". Use read, write, delete, execute, or access.`);
  return normalized;
}

function normalizeOperations(value, ruleNumber) {
  if (value === undefined || value === null || value === '') return null;
  const list = Array.isArray(value) ? value : String(value).split(',');
  // `all` and `any` mean "every operation", which is exactly what an omitted
  // `operations` list already means. Mapping them to a single operation made a
  // rule scoped to that one operation, so `operations: [all]` on a deny covered
  // `access` alone and quietly stopped covering reads, writes, deletes and
  // executes.
  const every = list.some((item) => {
    const op = String(item ?? '').trim().toLowerCase();
    return op === 'all' || op === 'any';
  });
  if (every) return null;
  const normalized = list.map((item) => normalizeOperation(item)).filter(Boolean);
  if (!normalized.length) throw new FilePolicyError(`Rule #${ruleNumber} has an empty "operations" list.`);
  return [...new Set(normalized)];
}

function normalizeAction(value, field) {
  const action = String(value ?? '').trim().toLowerCase();
  if (!VALID_ACTIONS.has(action)) throw new FilePolicyError(`Invalid ${field} action "${value}". Expected allow, warn, or deny.`);
  return action;
}

// Compile a rule's glob at parse time so an invalid pattern is reported with
// the offending rule and text, instead of leaking a raw RegExp error the first
// time the rule is evaluated (and passing `policy validate` in the meantime).
function assertCompilablePattern(pattern, index) {
  try {
    for (const expanded of expandBraces(pattern)) globToRegExp(expanded, { caseInsensitive: true });
  } catch (err) {
    throw new FilePolicyError(`Rule #${index + 1} has an invalid glob pattern "${pattern}": ${err.message}`);
  }
}

function normalizeRule(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FilePolicyError(`Rule #${index + 1} must be a map with a pattern and an action.`);
  }
  const allowed = new Set(['pattern', 'glob', 'action', 'operations', 'reason']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new FilePolicyError(`Unknown rule key "${key}" in rule #${index + 1}.`);
  }
  if (Object.hasOwn(raw, 'pattern') && Object.hasOwn(raw, 'glob')) {
    const normalize = (value) => typeof value === 'string' ? value.trim().replace(/\/$/, '/**') : null;
    const first = normalize(raw.pattern), second = normalize(raw.glob);
    if (!first || !second || first !== second) {
      throw new FilePolicyError(`Rule #${index + 1} sets conflicting "pattern" and "glob" values.`);
    }
  }
  const pattern = raw.pattern ?? raw.glob;
  if (typeof pattern !== 'string' || !pattern.trim()) {
    throw new FilePolicyError(`Rule #${index + 1} needs a non-empty "pattern".`);
  }
  if (typeof raw.action !== 'string' || !raw.action.trim()) {
    throw new FilePolicyError(`Rule #${index + 1} (${pattern}) needs an "action".`);
  }
  const reason = raw.reason == null || raw.reason === '' ? null : String(raw.reason);
  const trimmed = pattern.trim();
  const trimmedPattern = trimmed.endsWith('/') ? `${trimmed}**` : trimmed;
  assertCompilablePattern(trimmedPattern, index);
  return {
    pattern: trimmedPattern,
    action: normalizeAction(raw.action, `rule #${index + 1}`),
    operations: normalizeOperations(raw.operations, index + 1),
    reason,
    source: 'user',
  };
}

function defaultPolicy({ policyPath = null, source = 'default' } = {}) {
  return {
    version: 1,
    defaultAction: DEFAULT_ACTION,
    outsideWorkspaceAction: DEFAULT_OUTSIDE_ACTION,
    useDefaults: true,
    rules: [],
    defaults: DEFAULT_RULES,
    policyPath,
    source,
  };
}

/** Parses `.raytrace/files.yaml` text. An empty file is a valid policy with
 * defaults only. Throws FilePolicyError with a line number on bad input. */
export function parseFilePolicy(text, { policyPath = null } = {}) {
  const doc = parsePolicyDocument(text);
  const allowed = new Set(['version', 'default_action', 'outside_workspace', 'use_defaults', 'rules']);
  for (const key of Object.keys(doc)) {
    if (!allowed.has(key)) throw new FilePolicyError(`Unknown policy key "${key}".`);
  }
  if (doc.version !== undefined && doc.version !== 1) {
    throw new FilePolicyError(`Unsupported policy version "${doc.version}". This build understands version 1.`);
  }
  if (doc.default_action !== undefined && !VALID_ACTIONS.has(String(doc.default_action).toLowerCase())) {
    throw new FilePolicyError(`Invalid default_action "${doc.default_action}". Expected allow, warn, or deny.`);
  }
  if (doc.outside_workspace !== undefined && !VALID_ACTIONS.has(String(doc.outside_workspace).toLowerCase())) {
    throw new FilePolicyError(`Invalid outside_workspace "${doc.outside_workspace}". Expected allow, warn, or deny.`);
  }
  if (doc.use_defaults !== undefined && typeof doc.use_defaults !== 'boolean') {
    throw new FilePolicyError('"use_defaults" must be true or false.');
  }
  if (doc.rules !== undefined && !Array.isArray(doc.rules)) {
    throw new FilePolicyError('"rules" must be a list.');
  }
  const rules = (doc.rules ?? []).map((rule, index) => normalizeRule(rule, index));
  return {
    version: 1,
    defaultAction: doc.default_action === undefined ? DEFAULT_ACTION : String(doc.default_action).toLowerCase(),
    outsideWorkspaceAction: doc.outside_workspace === undefined ? DEFAULT_OUTSIDE_ACTION : String(doc.outside_workspace).toLowerCase(),
    useDefaults: doc.use_defaults !== false,
    rules,
    defaults: DEFAULT_RULES,
    policyPath,
    source: policyPath ? 'file' : 'default',
  };
}

/** Discovery order: explicit path, RAYTRACE_FILES_POLICY, `.raytrace/files.yaml`,
 * `.raytrace/files.yml`, then built-in defaults. */
export function loadFilePolicy({ policyPath = null, projectRoot = process.cwd(), env = process.env } = {}) {
  const root = resolve(projectRoot || process.cwd());
  const explicit = policyPath || env?.RAYTRACE_FILES_POLICY || null;
  if (explicit) {
    const file = isAbsolute(explicit) ? explicit : resolve(root, explicit);
    if (!existsSync(file)) throw new FilePolicyError(`File access policy not found: ${file}`);
    try {
      return parseFilePolicy(readFileSync(file, 'utf8'), { policyPath: file });
    } catch (error) {
      if (error instanceof FilePolicyError) throw new FilePolicyError(`${file}: ${error.message}`, { cause: error });
      throw error;
    }
  }
  for (const name of ['files.yaml', 'files.yml']) {
    const file = join(root, '.raytrace', name);
    if (!existsSync(file)) continue;
    try {
      return parseFilePolicy(readFileSync(file, 'utf8'), { policyPath: file });
    } catch (error) {
      if (error instanceof FilePolicyError) throw new FilePolicyError(`${file}: ${error.message}`, { cause: error });
      throw error;
    }
  }
  return defaultPolicy();
}

// ---------------------------------------------------------------------------
// Canonical paths and globs
// ---------------------------------------------------------------------------

export const toPosix = (value) => String(value ?? '').replace(/\\/g, '/');

function expandHomeTokens(value, homeDir) {
  const home = homeDir || process.env.HOME || homedir();
  if (!home) return String(value ?? '');
  let out = String(value ?? '');
  out = out.replace(/\$\{HOME\}|\$HOME/g, home);
  if (out === '~') out = home;
  else if (out.startsWith('~/') || out.startsWith('~\\')) out = `${home}${home.startsWith('/') ? '/' : sep}${out.slice(2)}`;
  return out;
}

function isAbsoluteLike(value) {
  return isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value);
}

function resolveDangling(pathValue) {
  // `realpathSync` fails for a path whose last segment is a dangling symlink.
  // Resolve that link by hand, then canonicalize its target, so a symlink to
  // a not-yet-created secret still lands where the rule expects it.
  let current = pathValue;
  const seen = new Set();
  for (let depth = 0; depth < 40; depth += 1) {
    if (seen.has(current)) return current;
    seen.add(current);
    try {
      const info = lstatSync(current);
      if (!info.isSymbolicLink()) return realpathSync(current);
      const target = readlinkSync(current);
      const next = isAbsolute(target) ? target : resolve(dirname(current), target);
      current = next;
      continue;
    } catch {
      break;
    }
  }
  // Walk to the nearest existing ancestor, realpath it, and re-append the
  // segments that do not exist yet.
  let cursor = pathValue;
  const tail = [];
  while (true) {
    try {
      const info = lstatSync(cursor);
      if (info.isSymbolicLink()) {
        const target = readlinkSync(cursor);
        const resolvedTarget = isAbsolute(target) ? target : resolve(dirname(cursor), target);
        return resolveDangling(tail.length ? join(resolvedTarget, ...tail) : resolvedTarget);
      }
      const real = realpathSync(cursor);
      return tail.length ? join(real, ...tail) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return pathValue;
      tail.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

// Resolve each component before processing `..`: a symlink changes which
// directory the operating system ascends from. Keep non-existent suffixes
// lexical so rules also cover paths that may be created later.
function resolveWithParents(pathValue) {
  const root = parse(pathValue).root;
  let current = root;
  for (const part of pathValue.slice(root.length).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { current = dirname(current); continue; }
    const next = join(current, part);
    try { lstatSync(next); } catch { current = next; continue; }
    current = resolveDangling(next);
  }
  return current;
}

/** Strips a Win32 device-namespace prefix: `\\?\C:\a` and `\\.\C:\a` name the
 * same file as `C:\a`, and `\\?\UNC\server\share` the same as `\\server\share`.
 * Left in place, `resolve()` keeps the prefix, so the path matches neither the
 * workspace nor `~`, and a denied file only gets the outside-workspace action. */
export function stripWin32DevicePrefix(value) {
  if (typeof value !== 'string') return value;
  const unc = /^[\\/]{2}[?.][\\/]UNC[\\/]/i.exec(value);
  if (unc) return `\\\\${value.slice(unc[0].length)}`;
  return value.replace(/^[\\/]{2}[?.][\\/](?=[A-Za-z]:(?:[\\/]|$))/, '');
}

/** Whether `target` is `root` or below it, by path segment (lexically). */
export function insideLexical(root, target) {
  if (!root || !target) return false;
  const base = toPosix(root).replace(/\/+$/, '');
  const value = toPosix(target);
  return value === base || value.startsWith(`${base}/`);
}

/** Expands `~` / `$HOME`, resolves `.` / `..`, and follows symlinks. A path
 * that does not exist yet is canonicalized through its nearest existing
 * ancestor, so a future file cannot escape a rule.
 *
 * `virtualRoots` are sandbox paths that only exist inside the sandbox. They
 * are resolved lexically, never through the host's `realpath`: on macOS
 * `/home` is a firmlink to `/System/Volumes/Data/home`, and `/home/node/.ssh`
 * must stay `/home/node/.ssh` for the hook and the guardrail validator. */
export function canonicalizePath(candidatePath, {
  cwd = null,
  workspaceRoot = process.cwd(),
  homeDir = null,
  virtualRoots = [],
  platform = process.platform,
} = {}) {
  const home = homeDir || process.env.HOME || homedir();
  const withHome = expandHomeTokens(candidatePath, home);
  const expanded = platform === 'win32' ? stripWin32DevicePrefix(withHome) : withHome;
  if (!expanded) return '';
  const base = cwd || workspaceRoot || process.cwd();
  // Guest (POSIX) paths on a Windows host are canonicalized lexically:
  // host resolve() would prefix the current drive (`E:\workspace\b`).
  // Host paths (drive-letter or backslash forms) keep the host
  // resolution below, including symlink following via resolveDangling.
  // shortcut: guest symlinks are not followed on win32 (no guest fs on
  // the host to follow them in); upgrade if guest fs is ever mounted.
  const posixStyle = expanded.startsWith('/')
    || (!isAbsoluteLike(expanded) && typeof base === 'string' && base.startsWith('/'));
  if (posixStyle && platform === 'win32') return posix.resolve(base, expanded);
  const absolute = isAbsoluteLike(expanded) ? resolve(expanded) : resolve(base, expanded);
  const virtual = (virtualRoots ?? []).some((root) => {
    if (!root) return false;
    // '/' means every path is virtual; host-resolving it would tie it to the
    // cwd drive on win32 and miss paths on other drives.
    if (root === '/') return true;
    const canonicalRoot = isAbsoluteLike(root) ? resolve(root) : resolve(base, root);
    return insideLexical(canonicalRoot, absolute);
  });
  if (virtual) return absolute;
  try {
    // Windows collapses `..` lexically before following links.
    if (platform === 'win32') return resolveDangling(absolute);
    const rawAbsolute = isAbsoluteLike(expanded) ? expanded : `${resolve(base)}${sep}${expanded}`;
    if (rawAbsolute.length > 4096) return resolveDangling(absolute);
    return resolveWithParents(rawAbsolute);
  } catch {
    return absolute;
  }
}

function splitTopLevel(text, separator) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    else if (text[index] === '}') depth -= 1;
    else if (text[index] === separator && depth === 0) { parts.push(text.slice(start, index)); start = index + 1; }
  }
  parts.push(text.slice(start));
  return parts;
}

function expandBraces(pattern) {
  const open = pattern.indexOf('{');
  if (open === -1) return [pattern];
  let depth = 0;
  let close = -1;
  for (let index = open; index < pattern.length; index += 1) {
    if (pattern[index] === '{') depth += 1;
    else if (pattern[index] === '}') {
      depth -= 1;
      if (depth === 0) { close = index; break; }
    }
  }
  if (close === -1) return [pattern];
  const parts = splitTopLevel(pattern.slice(open + 1, close), ',');
  if (parts.length < 2) return [pattern];
  const results = [];
  for (const part of parts) {
    for (const expanded of expandBraces(`${pattern.slice(0, open)}${part}${pattern.slice(close + 1)}`)) {
      results.push(expanded);
      if (results.length > MAX_GLOB_EXPANSIONS) {
        throw new Error(`brace expansion exceeds the ${MAX_GLOB_EXPANSIONS}-pattern limit`);
      }
    }
  }
  return results;
}

function escapeRegExp(char) {
  return /[\\^$.*+?()[\]{}|]/.test(char) ? `\\${char}` : char;
}

function globToRegExp(pattern, { caseInsensitive = false } = {}) {
  let source = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '\\') {
      if (index + 1 < pattern.length) source += escapeRegExp(pattern[index + 1]);
      index += 1;
      continue;
    }
    if (char === '*') {
      let stars = 0;
      while (pattern[index] === '*') { stars += 1; index += 1; }
      index -= 1;
      if (stars >= 2) {
        if (pattern[index + 1] === '/') { source += '(?:.*/)?'; index += 1; }
        else if (index === pattern.length - 1 && source.endsWith('/') && source !== '^/') {
          // A trailing `**` after a separator names the whole subtree, the
          // directory itself included: `tar czf out.tgz secrets/` reads every
          // file in it, and a rule that only matched `secrets/...` let the
          // archive through. So `secrets/**` also matches `secrets`, which
          // makes it behave like `secrets/**/*` and still stops it matching
          // the sibling `secretsx`.
          source = `${source.slice(0, -1)}(?:/.*)?`;
        } else {
          // Every other `**` keeps the meaning it has always had: any run,
          // `/` included. `**`, `**/secret**` and `.env**` are rules that were
          // matching before this change and must go on matching.
          source += '.*';
        }
      } else source += '[^/]*';
      continue;
    }
    if (char === '?') { source += '[^/]'; continue; }
    if (char === '[') {
      let end = index + 1;
      let cls = '';
      if (pattern[end] === '!' || pattern[end] === '^') { cls += '^'; end += 1; }
      if (pattern[end] === ']') { cls += '\\]'; end += 1; }
      while (end < pattern.length && pattern[end] !== ']') {
        const item = pattern[end];
        cls += item === '\\' ? '\\\\' : item;
        end += 1;
      }
      if (end >= pattern.length) { source += '\\['; continue; }
      source += `[${cls}]`;
      index = end;
      continue;
    }
    source += char === '/' ? '/' : escapeRegExp(char);
  }
  source += '$';
  return new RegExp(source, caseInsensitive ? 'i' : '');
}

const globCache = new Map();
function cachedGlob(pattern, options) {
  const key = `${options.caseInsensitive ? 'i' : 's'}\0${pattern}`;
  const hit = globCache.get(key);
  if (hit) return hit;
  const regex = globToRegExp(pattern, options);
  if (globCache.size >= GLOB_CACHE_LIMIT) globCache.clear();
  globCache.set(key, regex);
  return regex;
}

function matchGlob(pattern, value, options) {
  if (!pattern || value === null || value === undefined) return false;
  return expandBraces(pattern).some((expanded) => cachedGlob(expanded, options).test(value));
}

function ruleMatches(rule, { target, relPath, insideWorkspace, homeDir, caseInsensitive }) {
  const raw = String(rule.pattern ?? '').trim();
  if (!raw) return false;
  const expanded = expandHomeTokens(raw, homeDir);
  const pattern = toPosix(expanded).replace(/^\.\//, '');
  const options = { caseInsensitive };
  if (isAbsoluteLike(expanded)) {
    return matchGlob(posix.normalize(pattern), toPosix(target), options);
  }
  const normalized = posix.normalize(pattern);
  if (normalized.startsWith('**/')) {
    if (insideWorkspace && relPath && matchGlob(normalized, relPath, options)) return true;
    // `**/.env*` is a project-wide rule, but it should also catch the same
    // name outside the workspace (a home-directory .env, for example).
    return matchGlob(normalized, toPosix(target).replace(/^\/+/, ''), options);
  }
  if (!insideWorkspace || !relPath) return false;
  return matchGlob(normalized, relPath, options);
}

function decisionFor(rule, context, { source = rule.source ?? 'user' } = {}) {
  return {
    path: context.target,
    canonical_path: context.target,
    workspace_relative: context.insideWorkspace ? context.relPath : null,
    inside_workspace: context.insideWorkspace,
    outside_workspace: !context.insideWorkspace,
    action: rule.action,
    rule: rule.pattern,
    source,
    reason: rule.reason ?? null,
    operation: context.operation,
  };
}

function firstRule(rules, context) {
  for (const rule of rules ?? []) {
    if (rule.operations && context.operation && !rule.operations.includes(context.operation)) {
      if (!(context.fromCommand && rule.operations.includes('access'))) continue;
    }
    if (rule.operations && !context.operation) continue;
    if (ruleMatches(rule, context)) return rule;
  }
  return null;
}

function operationFromRole(role) {
  if (role === 'source') return 'read';
  if (role === 'destination' || role === 'replaced_destination') return 'write';
  return 'access';
}

/** The operation a syscall names, in the policy's small vocabulary. */
export function operationFromSyscall(name, role = 'target') {
  const syscall = String(name ?? '').toLowerCase();
  if (/^(?:unlink|unlinkat|rmdir)$/.test(syscall)) return 'delete';
  if (/^(?:rename|renameat|renameat2|mkdir|mkdirat|creat|truncate|ftruncate|chmod|fchmod|fchmodat|chown|fchownat|link|linkat|symlink|symlinkat)$/.test(syscall)) return 'write';
  if (/^(?:execve|execveat)$/.test(syscall)) return 'execute';
  if (/^(?:open|openat|openat2|read|readv|pread64|readlink|readlinkat|getdents64|stat|lstat|newfstatat|statx|access|faccessat)$/.test(syscall)) {
    return operationFromRole(role) === 'write' ? 'write' : 'read';
  }
  return operationFromRole(role);
}

/** Evaluates one path against a policy. First match wins; user rules first,
 * then defaults, then `outside_workspace`, then `default_action`. */
export function evaluateFileAccess(policy, candidatePath, {
  cwd = null,
  workspaceRoot = process.cwd(),
  homeDir = null,
  operation = null,
  virtualRoots = [],
  fromCommand = false,
} = {}) {
  const active = policy || defaultPolicy();
  const rawHome = homeDir || process.env.HOME || homedir();
  const home = rawHome
    ? canonicalizePath(rawHome, { cwd: workspaceRoot, workspaceRoot, homeDir: rawHome, virtualRoots })
    : rawHome;
  const workspace = canonicalizePath(workspaceRoot, { cwd: workspaceRoot, workspaceRoot, homeDir: home, virtualRoots });
  const target = canonicalizePath(candidatePath, {
    cwd: cwd || workspaceRoot, workspaceRoot: workspace, homeDir: home, virtualRoots,
  });
  if (!target) {
    return {
      path: '', canonical_path: '', workspace_relative: null, inside_workspace: false, outside_workspace: true,
      action: active.defaultAction ?? DEFAULT_ACTION, rule: 'default_action', source: 'policy',
      reason: null, operation: normalizeOperation(operation),
    };
  }
  const relativePath = toPosix(relative(workspace, target));
  const insideWorkspace = relativePath === '' || (relativePath !== '..' && !relativePath.startsWith('../') && !isAbsolute(relativePath));
  const context = {
    target,
    relPath: insideWorkspace ? relativePath : null,
    insideWorkspace,
    homeDir: home,
    caseInsensitive: process.platform === 'win32' || process.platform === 'darwin',
    operation: normalizeOperation(operation),
    fromCommand,
  };
  const userRule = firstRule(active.rules, context);
  if (userRule) return decisionFor(userRule, context, { source: 'user' });
  if (active.useDefaults !== false) {
    const builtIn = firstRule(active.defaults ?? DEFAULT_RULES, context);
    if (builtIn) return decisionFor(builtIn, context, { source: 'default' });
  }
  if (!insideWorkspace) {
    return decisionFor({
      pattern: 'outside_workspace',
      action: active.outsideWorkspaceAction ?? DEFAULT_OUTSIDE_ACTION,
      reason: 'The path resolves outside the project workspace',
    }, context, { source: 'policy' });
  }
  return decisionFor({
    pattern: 'default_action',
    action: active.defaultAction ?? DEFAULT_ACTION,
    reason: null,
  }, context, { source: 'policy' });
}

// ---------------------------------------------------------------------------
// Target extraction from recorded calls
// ---------------------------------------------------------------------------

const FILE_TOOL_WRITE = /^(?:Write|Edit|MultiEdit|NotebookEdit|create_file|write_file|write|edit|patch|multiedit|str_replace_editor|apply_patch)$/i;
const FILE_TOOL_DELETE = /^(?:Delete|Remove|delete_file|remove_file|rm)$/i;
const FILE_TOOL_READ = /^(?:Read|View|Open|read|read_file|view_file|cat)$/i;
const COMMAND_TOOL = /^(?:Bash|Shell|exec_command|run_command|terminal|shell|command|execute)$/i;
const SENSITIVE_NAMES = /^(?:\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|credentials(?:\.json)?|\.netrc|\.npmrc|\.pypirc|authorized_keys|known_hosts)$/i;
const SYSTEM_PREFIXES = /^\/(?:dev|proc|sys|run|usr|lib|lib64|bin|sbin)(?:\/|$)/;

function parseToolArguments(args) {
  if (args && typeof args === 'object') return args;
  if (typeof args !== 'string') return {};
  try {
    const parsed = JSON.parse(args);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function toolOperation(name) {
  if (FILE_TOOL_WRITE.test(name)) return 'write';
  if (FILE_TOOL_DELETE.test(name)) return 'delete';
  if (FILE_TOOL_READ.test(name)) return 'read';
  return 'access';
}

function pushPath(targets, value, operation, seen, fromCommand = false, targetCwd = null) {
  if (typeof value !== 'string') return;
  const path = value.trim();
  if (!path || path.length > 4096) return;
  // A glob word in a shell command is not a file the call touched, but a file
  // tool's `file_path` is a literal path: `/work/proj/app/[id]/page.tsx` is a
  // Next.js route, not a glob. The drop applies only to command extraction.
  if (fromCommand && /[*?[\]{}]/.test(path.replace(/\$\{HOME\}/g, ''))) return;
  if (/^(?:https?|wss?|ftp):\/\//i.test(path)) return;
  const key = `${operation}\0${targetCwd ?? ''}\0${path}`;
  if (seen.has(key)) return;
  seen.add(key);
  targets.push({ path, operation, ...(fromCommand ? { fromCommand: true } : {}), ...(targetCwd ? { cwd: targetCwd } : {}) });
}

function extractPatchTargets(text) {
  const targets = [];
  if (typeof text !== 'string' || !/\*{3}\s+(?:Begin Patch|Add File:|Update File:|Delete File:|Move to:)/.test(text)) {
    return targets;
  }
  const seen = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const deleteMatch = /^\*\*\*\s+Delete File:\s*(.+)$/.exec(line);
    if (deleteMatch) { pushPath(targets, deleteMatch[1], 'delete', seen); continue; }
    const writeMatch = /^\*\*\*\s+(?:Add File|Update File|Move to):\s*(.+)$/.exec(line);
    if (writeMatch) pushPath(targets, writeMatch[1], 'write', seen);
  }
  return targets;
}

/** The paths a tool call names in its arguments (Read/Write/Edit, apply_patch,
 * and common command tools). Best-effort: the policy matcher decides what matters. */
export function extractToolFileTargets(toolName, args) {
  const name = String(toolName ?? '');
  const input = parseToolArguments(args);
  const targets = [];
  const seen = new Set();
  const operation = toolOperation(name);
  const directKeys = ['file_path', 'filePath', 'absolute_path', 'dir_path', 'notebook_path', 'target_file', 'target_path', 'file', 'filename', 'path'];
  for (const key of directKeys) {
    const value = input[key];
    if (typeof value === 'string') pushPath(targets, value, operation, seen);
    else if (Array.isArray(value)) for (const item of value) pushPath(targets, item, operation, seen);
  }
  for (const key of ['source', 'source_path', 'old_path', 'from']) pushPath(targets, input[key], 'read', seen);
  for (const key of ['destination', 'destination_path', 'new_path', 'to']) pushPath(targets, input[key], 'write', seen);
  if (Array.isArray(input.paths)) for (const item of input.paths) pushPath(targets, item, operation, seen);
  if (Array.isArray(input.files)) for (const item of input.files) pushPath(targets, item, operation, seen);
  const patchSources = [
    typeof args === 'string' ? args : null,
    typeof input.input === 'string' ? input.input : null,
    typeof input.patch === 'string' ? input.patch : null,
  ];
  for (const source of patchSources) {
    if (!source) continue;
    if (/^apply_patch$/i.test(name) || source.includes('*** Begin Patch')) {
      for (const target of extractPatchTargets(source)) pushPath(targets, target.path, target.operation, seen);
    }
  }
  if (COMMAND_TOOL.test(name) || typeof input.command === 'string' || typeof input.cmd === 'string' || typeof input.script === 'string') {
    const command = input.command ?? input.cmd ?? input.script;
    if (typeof command === 'string') {
      for (const target of extractCommandTargets(command)) pushPath(targets, target.path, target.operation, seen, target.fromCommand, target.cwd ?? null);
    } else if (Array.isArray(command)) {
      for (const target of extractCommandTargets(command.map(String).join(' '))) pushPath(targets, target.path, target.operation, seen, target.fromCommand, target.cwd ?? null);
    }
  }
  return targets;
}

function shellTokensMeta(command) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;
  let quoted = false;
  for (const char of String(command ?? '')) {
    if (escaped) { current += char; escaped = false; continue; }
    if (quote === '"') {
      if (char === '\\') { escaped = true; continue; }
      if (char === '"') { quote = null; continue; }
      current += char;
      continue;
    }
    if (quote === "'") {
      if (char === "'") { quote = null; continue; }
      current += char;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; quoted = true; continue; }
    if (/\s/.test(char) || ';|&()'.includes(char)) {
      if (current) { tokens.push({ text: current, quoted }); current = ''; quoted = false; }
      continue;
    }
    current += char;
  }
  if (current) tokens.push({ text: current, quoted });
  return tokens;
}

function shellTokens(command) {
  return shellTokensMeta(command).map((t) => t.text);
}

const COMMANDS = new Set([
  'cd', 'echo', 'printf', 'export', 'set', 'unset', 'source', '.', 'eval', 'true', 'false', 'exit', 'return',
  'sh', 'bash', 'zsh', 'dash', 'ksh',
  'sudo', 'env', 'time', 'nice', 'nohup', 'command', 'builtin', 'exec', 'xargs',
  'npm', 'npx', 'pnpm', 'yarn', 'bun', 'node', 'python', 'python3', 'pip', 'pip3', 'uv', 'cargo', 'go',
  'git', 'gh', 'docker', 'kubectl', 'make', 'cmake', 'gradle', 'mvn', 'java', 'javac', 'deno',
  'ls', 'find', 'grep', 'rg', 'sed', 'awk', 'cat', 'head', 'tail', 'less', 'more', 'wc', 'sort', 'uniq',
  'cp', 'mv', 'rm', 'mkdir', 'rmdir', 'touch', 'chmod', 'chown', 'ln', 'stat', 'file', 'readlink', 'tee', 'dd', 'base64',
  'test', '[', 'if', 'then', 'else', 'fi', 'for', 'while', 'do', 'done', 'case', 'esac',
  'curl', 'wget', 'ssh', 'scp', 'rsync', 'tar', 'zip', 'unzip', 'gzip', 'gunzip',
]);

function pathCandidate(token, { allowBare = false } = {}) {
  if (!token || token.length > 4096) return false;
  if (token.startsWith('-') || token.includes('://') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) return false;
  if (token === '.' || token === '..') return false;
  if (/^\d+$/.test(token)) return false;
  const bare = token.replace(/[),]+$/, '').replace(/:\d+(?::\d+)?$/, '');
  if (!bare || COMMANDS.has(bare)) return false;
  if (SYSTEM_PREFIXES.test(bare)) return false;
  if (bare.startsWith('/') || bare.startsWith('~') || bare.startsWith('$HOME') || bare.startsWith('${HOME}') || bare.startsWith('./') || bare.startsWith('../')) return true;
  if (bare.includes('/')) return true;
  if (allowBare) return !/^\{.*\}$/.test(bare) && (bare.includes('.') || SENSITIVE_NAMES.test(bare));
  return SENSITIVE_NAMES.test(bare);
}

function isWrappedShellCommand(token, prevToken) {
  if (!/\s/.test(token)) return false;
  if (prevToken && /^-[a-z]*c$/i.test(prevToken)) return true;
  const firstWord = token.trimStart().split(/\s+/)[0];
  return COMMANDS.has(firstWord) || /;|&&|\|\||\||\b(?:bash|sh|zsh|dash|ksh)\b/.test(token);
}

const INLINE_CODE_RUNNERS = new Set(['node', 'deno', 'bun', 'python', 'python3', 'ruby', 'perl', 'php', 'awk']);

function expandShellTokensMeta(command, depth = 0) {
  const tokens = shellTokensMeta(command);
  if (depth >= 4) return tokens;
  const expanded = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const prev = index > 0 ? tokens[index - 1].text : null;
    if (isWrappedShellCommand(token.text, prev)) {
      expanded.push(...expandShellTokensMeta(token.text, depth + 1));
    } else {
      expanded.push(token);
    }
  }
  return expanded;
}

const DELETE_COMMANDS = new Set(['rm', 'unlink', 'rmdir', 'shred']);
const WRITE_COMMANDS = new Set(['touch', 'mkdir', 'tee', 'truncate']);
const BARE_FILE_COMMANDS = new Set([
  ...DELETE_COMMANDS,
  ...WRITE_COMMANDS,
  'cat', 'head', 'tail', 'less', 'more', 'stat', 'file', 'readlink', 'wc',
]);
const READ_COMMANDS = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'egrep', 'fgrep',
  'wc', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'xxd', 'hexdump', 'strings', 'file',
  'stat', 'ls', 'readlink', 'jq',
]);
const EXEC_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'python', 'python3', 'node', 'bun', 'deno', 'ruby', 'perl']);
const PREFIX_WRAPPERS = new Set(['sudo', 'env', 'time', 'nice', 'nohup', 'command', 'builtin', 'exec', 'xargs', 'do', 'then', 'else']);

function unquotedHeredoc(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '\\' && i + 1 < line.length) { i += 1; continue; }
    if (ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      const rest = line.slice(i);
      const m = /^<<(-?)\s*(?:['"\\]*)([A-Za-z_][A-Za-z0-9_-]*)['"]?(?:\s|$)/.exec(rest);
      if (!m) return null;
      const feeder = line.slice(0, i).split(/[;&|]/).pop();
      const dataOnly = /^\s*(?:sudo\s+)?(?:cat|tee)\b/.test(feeder) && !line.includes('|');
      return { stripTabs: m[1] === '-', endTag: m[2], keepBody: !dataOnly };
    }
  }
  return null;
}

function stripHeredocs(command) {
  const lines = String(command ?? '').split(/\r?\n/);
  const kept = [];
  let active = null;
  for (const line of lines) {
    if (active !== null) {
      const candidate = active.stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate === active.endTag) { active = null; continue; }
      if (active.keepBody) kept.push(line);
      continue;
    }
    kept.push(line);
    active = unquotedHeredoc(line);
  }
  return kept.join('\n');
}

function splitShellClausesMeta(command) {
  command = stripHeredocs(command);
  const clauses = [];
  let current = '';
  let quote = null;
  let prevWasPipe = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) { current += ch + command[++i]; continue; }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === '\\' && i + 1 < command.length) { current += ch + command[++i]; continue; }
    if (ch === ';' || ch === '|' || ch === '\n') {
      const isPipe = ch === '|' && command[i + 1] !== '|';
      const endsList = ch === ';' || ch === '\n';
      if (current.trim()) clauses.push({ text: current.trim(), inPipeline: prevWasPipe || isPipe, endsList, endsBackground: false });
      if (ch === '|' && command[i + 1] === '|') i += 1;
      prevWasPipe = isPipe;
      current = '';
      continue;
    }
    if (ch === '&') {
      if (command[i + 1] === '&') {
        if (current.trim()) clauses.push({ text: current.trim(), inPipeline: prevWasPipe, endsList: false, endsBackground: false });
        i += 1;
        prevWasPipe = false;
        current = '';
        continue;
      }
      const prevChar = i > 0 ? command[i - 1] : '';
      const nextChar = command[i + 1] ?? '';
      if (prevChar !== '>' && prevChar !== '<' && nextChar !== '>') {
        if (current.trim()) clauses.push({ text: current.trim(), inPipeline: prevWasPipe, endsList: true, endsBackground: true });
        prevWasPipe = false;
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) clauses.push({ text: current.trim(), inPipeline: prevWasPipe, endsList: true, endsBackground: false });
  return clauses;
}

function splitShellClauses(command) {
  return splitShellClausesMeta(command).map((c) => c.text);
}

const WRAPPER_VALUED_FLAGS = {
  sudo: new Set(['-u', '--user', '-g', '--group', '-C', '-D', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type', '-T', '--command-timeout']),
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  nice: new Set(['-n', '--adjustment']),
  xargs: new Set(['-n', '--max-args', '-P', '--max-procs', '-I', '-L', '--max-lines', '-d', '--delimiter', '-s', '--max-chars', '-a', '--arg-file']),
  exec: new Set(['-a']),
};

function clauseBaseCommand(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx += 1; continue; }
    if (PREFIX_WRAPPERS.has(tok)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        const flag = tokens[idx];
        idx += 1;
        if (flag === '--') break;
        if (!flag.includes('=') && WRAPPER_VALUED_FLAGS[tok]?.has(flag) && idx < tokens.length) idx += 1;
      }
      continue;
    }
    break;
  }
  const cmd = tokens[idx] ?? '';
  return { idx, cmd, base: cmd.split('/').pop(), args: tokens.slice(idx + 1) };
}

function clauseOperation(tokens) {
  const { cmd, base, args } = clauseBaseCommand(tokens);
  if (!cmd) return 'access';
  if (DELETE_COMMANDS.has(base)) return 'delete';
  if (WRITE_COMMANDS.has(base)) return 'write';
  if (base === 'sed' || base === 'perl') {
    if (args.some((t) => /^-[a-zA-Z]*i|^--in-place/.test(t))) return 'write';
    if (base === 'sed') return 'read';
  }
  if (base === 'find') {
    if (args.includes('-delete')) return 'delete';
    if (args.some((t) => /^-(?:exec|execdir|ok|okdir)$/.test(t))) return 'access';
    return 'read';
  }
  if (base === 'git') {
    const sub = args.find((t, i) => !t.startsWith('-') && args[i - 1] !== '-C' && args[i - 1] !== '-c');
    if (sub === 'rm' && !args.includes('--cached')) return 'delete';
    if (sub === 'clean' && !args.some((t) => t === '-n' || t === '--dry-run' || /^-[A-Za-z]*n/.test(t))) return 'delete';
  }
  if (READ_COMMANDS.has(base)) return 'read';
  if (EXEC_WRAPPERS.has(base) && !args.some((t) => /^-[a-z]*c$/i.test(t))) return 'execute';
  if (cmd.startsWith('./') || cmd.startsWith('../') || cmd.startsWith('/')) return 'execute';
  return 'access';
}

function splitRedirectPieces(token) {
  const out = [];
  const raw = String(token ?? '');
  let cur = '';
  let nextOp = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '>' || ch === '<') {
      if (cur.trim()) out.push({ text: cur, redirectOp: nextOp });
      while (raw[i + 1] === ch) i += 1;
      if (out.length && /^\d+$/.test(cur.trim())) out.pop();
      nextOp = ch === '>' ? 'write' : 'read';
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push({ text: cur, redirectOp: nextOp });
  return out;
}

const COMMAND_VALUED_FLAGS = {
  head: new Set(['-n', '-c', '--lines', '--bytes']),
  tail: new Set(['-n', '-c', '--lines', '--bytes']),
  stat: new Set(['-c', '--format', '--printf']),
  sed: new Set(['-e', '-f']),
  touch: new Set(['-d', '--date', '-t', '-r', '--reference']),
  truncate: new Set(['-s', '-r', '--size', '--reference']),
};
const FILE_ONLY_COMMANDS = new Set(['rm', 'unlink', 'rmdir', 'shred', 'touch', 'truncate', 'tee', 'cat']);

const UNKNOWN_CD_TARGET_RE = /\$(?!HOME\b|\{HOME\})|`/;

function joinTrackCwd(baseCwd, rel) {
  if (!rel) return baseCwd;
  if (/^(?:\/|~|\$\{?HOME\}?|[A-Za-z]:[\\/])/.test(rel)) return rel;
  if (!baseCwd) return rel;
  return baseCwd.endsWith('/') ? `${baseCwd}${rel}` : `${baseCwd}/${rel}`;
}

function resolveCdTarget(args) {
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i];
    if (t === '--') return args[i + 1] ?? null;
    if (t === '-' || !t.startsWith('-')) return t;
  }
  return null;
}

function countUnquotedParens(clause) {
  let opens = 0;
  let closes = 0;
  let quote = null;
  for (let i = 0; i < clause.length; i += 1) {
    const ch = clause[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < clause.length) { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '\\' && i + 1 < clause.length) { i += 1; continue; }
    if (ch === '(') opens += 1;
    else if (ch === ')') closes += 1;
  }
  return { opens, closes };
}

/** Paths a shell command appears to touch. This is a reporting aid, not a
 * sandbox: the kernel's recorded operations are the stronger witness. */
export function extractCommandTargets(command) {
  const text = String(command ?? '').trim();
  if (!text) return [];
  const targets = [];
  const seen = new Set();
  for (const patchTarget of extractPatchTargets(text)) {
    pushPath(targets, patchTarget.path, patchTarget.operation, seen);
  }
  let currentCwd = null;
  let prevCwd = null;
  let cwdUnknown = false;
  const UNKNOWN_CWD = Symbol('unknown');
  const isAnchoredTarget = (dest) => /^(?:\/|~|\$\{?HOME\}?|[A-Za-z]:[\\/])/.test(dest);
  const dirStack = [];
  const subshellStack = [];
  const snapshotCwd = () => ({ currentCwd, prevCwd, cwdUnknown, stackLen: dirStack.length });
  const restoreCwd = (s) => {
    currentCwd = s.currentCwd;
    prevCwd = s.prevCwd;
    cwdUnknown = s.cwdUnknown;
    dirStack.length = s.stackLen;
  };
  let bgListStart = snapshotCwd();
  for (const { text: clause, inPipeline, endsList, endsBackground } of splitShellClausesMeta(text)) {
    const { opens, closes } = countUnquotedParens(clause);
    for (let k = 0; k < opens; k += 1) {
      subshellStack.push(snapshotCwd());
    }
    const savedBeforePipeline = inPipeline ? snapshotCwd() : null;

    const rawTokens = shellTokens(clause);
    const { cmd, base, args } = clauseBaseCommand(rawTokens);
    const clauseCwd = cwdUnknown ? null : currentCwd;
    const finishEarlyClause = () => {
      if (savedBeforePipeline) restoreCwd(savedBeforePipeline);
      if (endsBackground) restoreCwd(bgListStart);
      for (let k = 0; k < closes && subshellStack.length > 0; k += 1) restoreCwd(subshellStack.pop());
      if (endsList) bgListStart = snapshotCwd();
    };
    if (base === 'cd') {
      const dest = resolveCdTarget(args);
      if (!dest) {
        prevCwd = cwdUnknown ? UNKNOWN_CWD : currentCwd;
        currentCwd = '~';
        cwdUnknown = false;
        finishEarlyClause();
        continue;
      }
      if (dest === '-') {
        const tmp = cwdUnknown ? UNKNOWN_CWD : currentCwd;
        if (prevCwd === UNKNOWN_CWD) { currentCwd = null; cwdUnknown = true; }
        else { currentCwd = prevCwd; cwdUnknown = false; }
        prevCwd = tmp;
      } else if (UNKNOWN_CD_TARGET_RE.test(dest)) {
        prevCwd = cwdUnknown ? UNKNOWN_CWD : currentCwd;
        currentCwd = null;
        cwdUnknown = true;
      } else if (cwdUnknown) {
        if (isAnchoredTarget(dest)) {
          prevCwd = UNKNOWN_CWD;
          currentCwd = dest;
          cwdUnknown = false;
        }
      } else {
        prevCwd = currentCwd;
        currentCwd = joinTrackCwd(currentCwd, dest);
      }
    } else if (base === 'pushd') {
      const dest = resolveCdTarget(args);
      if (dest && UNKNOWN_CD_TARGET_RE.test(dest)) {
        dirStack.push(cwdUnknown ? UNKNOWN_CWD : currentCwd);
        prevCwd = cwdUnknown ? UNKNOWN_CWD : currentCwd;
        currentCwd = null;
        cwdUnknown = true;
      } else if (dest) {
        if (cwdUnknown && !isAnchoredTarget(dest)) {
          dirStack.push(UNKNOWN_CWD);
        } else {
          dirStack.push(cwdUnknown ? UNKNOWN_CWD : currentCwd);
          prevCwd = cwdUnknown ? UNKNOWN_CWD : currentCwd;
          currentCwd = isAnchoredTarget(dest) ? dest : joinTrackCwd(currentCwd, dest);
          cwdUnknown = false;
        }
      } else if (dirStack.length) {
        const top = dirStack.pop();
        dirStack.push(cwdUnknown ? UNKNOWN_CWD : currentCwd);
        if (top === UNKNOWN_CWD) { currentCwd = null; cwdUnknown = true; }
        else { currentCwd = top; cwdUnknown = false; }
      }
    } else if (base === 'popd') {
      const popped = dirStack.length ? dirStack.pop() : null;
      if (popped === UNKNOWN_CWD) { currentCwd = null; cwdUnknown = true; }
      else { currentCwd = popped; cwdUnknown = false; }
      finishEarlyClause();
      continue;
    }
    const rawArgs = args;
    const baseOp = clauseOperation(rawTokens);
    const expanded = expandShellTokensMeta(clause);
    const positional = [];
    const isPositionalCopy = base === 'cp' || base === 'mv' || base === 'install' || base === 'rsync' || base === 'ln';
    const rsyncDryRun = base === 'rsync' && expanded.some((t) => !t.quoted && (t.text === '--dry-run' || /^-[A-Za-z]*n/.test(t.text)));
    const tarCreate = base === 'tar' && (expanded.some((t) => /^--create$/.test(t.text) || /^-[A-Za-z]*c/.test(t.text)) || /^[A-Za-z]*c[A-Za-z]*$/.test(rawArgs[0] ?? ''));
    const tarExtract = base === 'tar' && (expanded.some((t) => /^--(?:extract|get)$/.test(t.text) || /^-[A-Za-z]*x/.test(t.text)) || /^[A-Za-z]*x[A-Za-z]*$/.test(rawArgs[0] ?? ''));
    let pendingRedirectOp = null;
    let skipNextHeredocDelim = false;
    let prevFlag = null;
    let sedScriptPending = base === 'sed';
    let seenCommand = false;
    let tarKeyFlagsPending = base === 'tar';
    let targetDir = null;

    for (const tokenObj of expanded) {
      const token = tokenObj.text;
      if (isPositionalCopy && !tokenObj.quoted && token.startsWith('#')) break;
      if (skipNextHeredocDelim) { skipNextHeredocDelim = false; prevFlag = null; continue; }
      if (!tokenObj.quoted && /^(?:\d*)<<-?$/.test(token)) { skipNextHeredocDelim = true; prevFlag = null; continue; }
      if (!tokenObj.quoted && /^(?:\d*|&)?>>?$/.test(token)) { pendingRedirectOp = 'write'; prevFlag = null; continue; }
      if (!tokenObj.quoted && /^(?:\d*)<$/.test(token)) { pendingRedirectOp = 'read'; prevFlag = null; continue; }
      const tokenRedirect = pendingRedirectOp;
      pendingRedirectOp = null;

      if (isPositionalCopy && !tokenRedirect) {
        if (!seenCommand && (token === cmd || token === base)) { seenCommand = true; prevFlag = null; continue; }
        if (base !== 'rsync' && token.startsWith('--target-directory=')) {
          targetDir = token.slice('--target-directory='.length).trim();
          prevFlag = null;
          continue;
        }
        if (base !== 'rsync' && (prevFlag === '-t' || prevFlag === '--target-directory')) {
          targetDir = token;
          prevFlag = null;
          continue;
        }
        if ((base === 'install' && /^(?:-m|-o|-g|-S)$/.test(prevFlag ?? ''))
          || ((base === 'cp' || base === 'mv') && (prevFlag === '-S' || prevFlag === '--suffix'))
          || (base === 'rsync' && /^(?:-e|--exclude|--include|--filter|--rsh)$/.test(prevFlag ?? ''))) {
          prevFlag = null;
          continue;
        }
      }

      let gluedCurl = null;
      if (!tokenObj.quoted && token.startsWith('-') && !token.includes('=')) {
        const glued = (base === 'curl' && /^(-[sSLfIkvi46]*[oTdFcKb])(.+)$/.exec(token))
          || (base === 'wget' && /^(-[qnvNck]*[oOPi])(.+)$/.exec(token))
          || (base === 'tar' && /^(-C)(.+)$/.exec(token))
          || (base === 'tar' && /^(-[A-Za-z]*f)(.+)$/.exec(token))
          || (base === 'unzip' && /^(-d)(.+)$/.exec(token));
        if (glued) {
          prevFlag = glued[1];
          gluedCurl = glued[2];
        } else {
          if (base === 'sed' && (token === '-e' || token === '-f')) sedScriptPending = token === '-e';
          prevFlag = (base === 'sed' && token !== '-e' && token !== '-f') ? null : token;
          continue;
        }
      }
      const effectiveToken = gluedCurl ?? token;

      const isKnownPathCmd = !effectiveToken.includes('<') && !effectiveToken.includes('>')
        && (Boolean(COMMAND_VALUED_FLAGS[base]) || base === 'sed' || base === 'tar' || base === 'curl' || base === 'wget' || base === 'dd' || base === 'unzip');
      if (!seenCommand && !tokenRedirect && (effectiveToken === base || (isKnownPathCmd && effectiveToken === cmd))) {
        seenCommand = true;
        prevFlag = null;
        continue;
      }

      if (base === 'sed' && !tokenRedirect && sedScriptPending && (prevFlag === '-e' || prevFlag === null)) {
        sedScriptPending = false;
        prevFlag = null;
        continue;
      }

      if (tarKeyFlagsPending && seenCommand && !tokenRedirect && !tokenObj.quoted && !token.startsWith('-')) {
        tarKeyFlagsPending = false;
        if (/^[A-Za-z]+$/.test(token) && /[cxtrukf]/.test(token)) {
          prevFlag = `-${token}`;
          continue;
        }
      }
      if (seenCommand && base === 'tar' && token.startsWith('-')) tarKeyFlagsPending = false;

      if (!tokenRedirect && prevFlag && COMMAND_VALUED_FLAGS[base]?.has(prevFlag)) {
        prevFlag = null;
        continue;
      }

      let curlOp = null;
      if (base === 'curl' || base === 'wget') {
        const shortWrite = (base === 'curl' && /^-[A-Za-z]*[oc]$/.test(prevFlag ?? ''))
          || (base === 'wget' && /^-[A-Za-z]*[oOP]$/.test(prevFlag ?? ''));
        const shortRead = (base === 'curl' && /^-[A-Za-z]*[TdFKb]$/.test(prevFlag ?? ''))
          || (base === 'wget' && /^-[A-Za-z]*i$/.test(prevFlag ?? ''));
        const longWrite = (base === 'curl' && (/^--cookie-jar(?:=|$)/.test(prevFlag ?? '') || /^--cookie-jar=/.test(effectiveToken)))
          || /^(?:--output|--output-document|--directory-prefix)(?:=|$)/.test(prevFlag ?? '')
          || /^(?:--output|--output-document|--directory-prefix)=/.test(effectiveToken);
        const longRead = (base === 'curl' && (/^--(?:config|cookie)(?:=|$)/.test(prevFlag ?? '') || /^--(?:config|cookie)=/.test(effectiveToken)))
          || (base === 'wget' && (/^--input-file(?:=|$)/.test(prevFlag ?? '') || /^--input-file=/.test(effectiveToken)))
          || /^(?:--upload-file|--data(?:-binary|-raw|-urlencode)?)(?:=|$)/.test(prevFlag ?? '')
          || effectiveToken.includes('@');
        if (shortWrite || longWrite) curlOp = 'write';
        else if (shortRead || longRead) curlOp = 'read';
      } else if (base === 'dd') {
        if (effectiveToken.startsWith('of=')) curlOp = 'write';
        else if (effectiveToken.startsWith('if=')) curlOp = 'read';
      } else if (base === 'tar') {
        if (/^(?:-C|--directory)(?:=|$)/.test(prevFlag ?? '') || effectiveToken.startsWith('--directory=')) {
          curlOp = tarExtract ? 'write' : 'read';
        } else if ((prevFlag && prevFlag.startsWith('-') && (/f$/.test(prevFlag) || prevFlag === '--file')) || effectiveToken.startsWith('--file=')) {
          curlOp = tarCreate ? 'write' : 'read';
        }
      } else if (base === 'unzip') {
        if (/^(?:-d|--extract)(?:=|$)/.test(prevFlag ?? '') || effectiveToken.startsWith('--directory=')) curlOp = 'write';
        else curlOp = 'read';
      }
      prevFlag = null;

      if (!tokenObj.quoted && effectiveToken.startsWith('<<')) continue;
      const pieces = tokenObj.quoted ? [{ text: effectiveToken, redirectOp: null }] : splitRedirectPieces(effectiveToken);
      for (const piece of pieces) {
        const pieceOp = piece.redirectOp ?? tokenRedirect;
        const allowBare = !INLINE_CODE_RUNNERS.has(base)
          && (Boolean(pieceOp) || (!tokenObj.quoted && !curlOp && (BARE_FILE_COMMANDS.has(base) || base === 'sed' || isPositionalCopy)));
        for (const part of tokenPathParts(piece.text)) {
          const cleaned = part.replace(/[),]+$/, '').replace(/:\d+(?::\d+)?$/, '');
          if (!pieceOp && !curlOp && isPositionalCopy) {
            if (cleaned === '.' || cleaned === '..' || pathCandidate(cleaned, { allowBare }) || (!tokenObj.quoted && !/^\d+$/.test(cleaned) && !cleaned.startsWith('-') && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(cleaned) && !cleaned.includes('://'))) {
              positional.push(cleaned);
              continue;
            }
          }
          const bareOperand = FILE_ONLY_COMMANDS.has(base) && !tokenObj.quoted && rawArgs.includes(cleaned)
            && /^[A-Za-z_][\w.-]*$/.test(cleaned);
          if (!bareOperand && !pathCandidate(cleaned, { allowBare })) continue;
          const op = pieceOp ?? curlOp ?? baseOp;
          pushPath(targets, cleaned, op, seen, true, clauseCwd);
        }
      }
    }

    if ((targetDir || positional.length > 0) && isPositionalCopy) {
      if (targetDir) {
        for (const src of positional) {
          if (src === '.' || src === '..') continue;
          if (pathCandidate(src, { allowBare: true })) {
            pushPath(targets, src, base === 'mv' ? 'delete' : 'read', seen, true, clauseCwd);
          }
        }
        if (pathCandidate(targetDir, { allowBare: true })) {
          pushPath(targets, targetDir, rsyncDryRun ? 'access' : 'write', seen, true, clauseCwd);
        }
      } else if (base === 'install' && expanded.some((t) => t.text === '-d' || t.text === '--directory')) {
        for (const dir of positional) {
          if (dir !== '.' && dir !== '..' && pathCandidate(dir, { allowBare: true })) {
            pushPath(targets, dir, 'write', seen, true, clauseCwd);
          }
        }
      } else {
        for (let idx = 0; idx < positional.length; idx += 1) {
          const entry = positional[idx];
          if (entry === '.' || entry === '..') continue;
          const isDest = positional.length >= 2 && idx === positional.length - 1;
          const op = isDest ? (rsyncDryRun ? 'access' : 'write') : (base === 'mv' ? 'delete' : 'read');
          if (pathCandidate(entry, { allowBare: true }) || isDest) {
            pushPath(targets, entry, op, seen, true, clauseCwd);
          }
        }
      }
    }

    if (savedBeforePipeline) restoreCwd(savedBeforePipeline);
    if (endsBackground) restoreCwd(bgListStart);
    for (let k = 0; k < closes && subshellStack.length > 0; k += 1) {
      restoreCwd(subshellStack.pop());
    }
    if (endsList) bgListStart = snapshotCwd();
  }
  return targets;
}

/** The pieces of one shell word that can name a file. A word can carry a
 * path without starting with it:
 *   - a redirect with no space around it: `echo key>>~/.ssh/authorized_keys`,
 *     `cat<~/.ssh/id_rsa`
 *   - curl's "read this file" marker: `curl -d @~/.ssh/id_rsa`
 *   - an option or form field value: `--data-binary=@/path`, `-F file=@/path`,
 *     `--git-dir=/path`, `KUBECONFIG=~/.kube/config`
 *   - an inline script snippet: `open('/home/node/.ssh/id_rsa').read()`
 * Without this, wrapped commands (`bash -c "..."`), inline scripts, and
 * `curl -d @file` slipped past every rule. */
function tokenPathParts(token) {
  const parts = [];
  for (const piece of String(token ?? '').split(/[<>]+/)) {
    let value = piece.trim();
    if (!value) continue;
    const option = value.match(/^--?[A-Za-z0-9][\w-]*=(.*)$/);
    const assignment = value.match(/^[A-Za-z_][A-Za-z0-9_]*=(.*)$/);
    if (option) value = option[1];
    else if (assignment) value = assignment[1];
    value = value.replace(/^@/, '');
    if (!value) continue;
    if (/[()`'"]/.test(value)) {
      for (const match of value.matchAll(/(['"`])((?:~|\$\{?HOME\}?|\.\.?\/|\/)[^'"`\s)]+|(?:\.env(?:\.[^'"`\s)]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|\.netrc|\.npmrc|\.pypirc))\1/gi)) {
        parts.push(match[2]);
      }
      if (/^[A-Za-z_][\w.]*\(/.test(value)) continue;
    }
    parts.push(value);
  }
  return parts;
}

function operationFromSnapshotStatus(status) {
  if (status === 'D') return 'delete';
  if (status === 'R') return 'rename';
  return 'write';
}

function operationFromActivityFact(fact) {
  const effect = String(fact?.effect ?? '').toLowerCase();
  if (effect === 'read') return 'read';
  if (effect === 'deleted') return 'delete';
  if (effect === 'renamed') return 'rename';
  if (effect === 'attempted') {
    if (!fact?.intent) return 'access';
    try { return normalizeOperation(fact.intent) || 'access'; }
    catch { return 'access'; }
  }
  return 'write';
}

/**
 * Evaluates recorded file operations, proposed tool/command targets, snapshot
 * changes, and descendant commands against the policy. Returns deduplicated
 * violations (`allow` decisions are omitted).
 *
 * `filePolicy: null` disables the check explicitly. `undefined` loads the
 * policy for `workspaceRoot` (defaults when no file exists).
 */
export function evaluateCallFileViolations({
  command = null,
  descendants = null,
  toolName = null,
  args = null,
  fileTargets = null,
  activityFacts = null,
  snapshot = null,
  targets = null,
  filePolicy = undefined,
  workspaceRoot = process.cwd(),
  cwd = null,
  homeDir = null,
  virtualRoots = [],
} = {}) {
  if (filePolicy === null) return [];
  let policy = filePolicy;
  if (policy === undefined) {
    try { policy = loadFilePolicy({ projectRoot: workspaceRoot }); }
    catch { policy = defaultPolicy(); }
  }
  const candidates = [];
  for (const target of targets ?? []) {
    if (typeof target === 'string' && target.trim()) candidates.push({ path: target.trim(), operation: 'access', cwd: null });
    else if (target && typeof target.path === 'string' && target.path.trim()) {
      candidates.push({ path: target.path.trim(), operation: target.operation ?? 'access', cwd: target.cwd ?? null });
    }
  }
  for (const target of fileTargets ?? []) {
    const path = target?.observed_path || target?.supplied_path;
    if (typeof path !== 'string' || !path.trim()) continue;
    candidates.push({
      path: path.trim(),
      operation: operationFromSyscall(target.syscall_name, target.target_role),
      cwd: target.observed_path ? null : (target.base_path ?? null),
    });
  }
  for (const fact of activityFacts ?? []) {
    if (fact?.kind !== 'file') continue;
    const path = fact.subject ?? fact.path;
    if (typeof path === 'string' && path.trim()) candidates.push({ path: path.trim(), operation: operationFromActivityFact(fact), cwd: null });
    if (typeof fact.to === 'string' && fact.to.trim()) candidates.push({ path: fact.to.trim(), operation: 'rename', cwd: null });
  }
  for (const change of snapshot?.changes ?? []) {
    if (typeof change?.path === 'string' && change.path.trim()) {
      candidates.push({ path: change.path.trim(), operation: operationFromSnapshotStatus(change.status), cwd: null });
    }
  }
  if (toolName || args != null) candidates.push(...extractToolFileTargets(toolName, args));
  if (typeof command === 'string' && command.trim()) candidates.push(...extractCommandTargets(command));
  for (const child of descendants ?? []) {
    const childCommand = typeof child?.command === 'string' ? child.command
      : Array.isArray(child?.argv) ? child.argv.join(' ') : null;
    if (childCommand) candidates.push(...extractCommandTargets(childCommand));
  }

  const violations = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const resolvedCwd = candidate.cwd
      ? canonicalizePath(candidate.cwd, { cwd: cwd ?? workspaceRoot, workspaceRoot, homeDir, virtualRoots })
      : (cwd ?? workspaceRoot);
    const result = evaluateFileAccess(policy, candidate.path, {
      cwd: resolvedCwd,
      workspaceRoot,
      homeDir,
      operation: candidate.operation ?? 'access',
      virtualRoots,
      fromCommand: candidate.fromCommand ?? false,
    });
    if (result.action !== 'warn' && result.action !== 'deny') continue;
    const key = `${result.canonical_path}\0${result.rule}\0${result.action}\0${result.operation ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    violations.push({
      path: result.path,
      canonical_path: result.canonical_path,
      rule: result.rule,
      action: result.action,
      operation: result.operation ?? 'access',
      source: result.source,
      reason: result.reason,
    });
    if (violations.length >= MAX_VIOLATIONS) break;
  }
  violations.sort((left, right) => (left.action === right.action ? 0 : left.action === 'deny' ? -1 : 1));
  return violations;
}

export { defaultPolicy as defaultFilePolicy };
