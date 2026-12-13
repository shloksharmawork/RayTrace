// Egress firewall policy (.raytrace/egress.yaml): parser, validator, and
// audit/enforce evaluator for outbound domains, IPv4/CIDRs, and ports (#172).
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const TOP_KEYS = new Set(['version', 'mode', 'default', 'rules']);
const RULE_KEYS = new Set(['action', 'domain', 'cidr', 'ip', 'port', 'ports', 'reason']);
const MODES = new Set(['enforce', 'audit']);
const ACTIONS = new Set(['allow', 'deny']);

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function parseScalar(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  if (/^\d+$/.test(s)) return Number(s);
  if (s === 'true') return true;
  if (s === 'false') return false;
  return s;
}

function parseValue(raw) {
  const s = String(raw ?? '').trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).replace(/,\s*$/, '').trim();
    return inner ? inner.split(',').map((item) => parseScalar(item)) : [];
  }
  return parseScalar(s);
}

function parseIpv4(ip) {
  let raw = String(ip ?? '').trim();
  if (raw.startsWith('[') && raw.endsWith(']')) raw = raw.slice(1, -1);
  // Unwrap IPv6-mapped IPv4 (::ffff:169.254.169.254 or ::ffff:a9fe:a9fe).
  const mappedQuad = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(raw);
  if (mappedQuad) raw = mappedQuad[1];
  else {
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(raw);
    if (mappedHex) return (((parseInt(mappedHex[1], 16) << 16) | parseInt(mappedHex[2], 16)) >>> 0);
  }
  const parts = raw.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    num = ((num << 8) | n) >>> 0;
  }
  return num;
}

function parseCidr(raw) {
  const text = String(raw ?? '').trim();
  const slash = text.indexOf('/');
  const ipStr = slash === -1 ? text : text.slice(0, slash);
  const ip = parseIpv4(ipStr);
  if (ip === null) return null;
  const prefix = slash === -1 ? 32 : Number(text.slice(slash + 1));
  if (slash !== -1 && (!/^\d{1,2}$/.test(text.slice(slash + 1)) || prefix < 0 || prefix > 32)) return null;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { raw: slash === -1 ? `${ipStr}/32` : text, network: (ip & mask) >>> 0, mask };
}

function normalizePorts(rawPort, rawPorts, lineNo) {
  if (rawPort === undefined && rawPorts === undefined) return null;
  // Both keys accept a list as well as a scalar -- `assignRuleField` treats
  // `port` the same as `ports`, and `parseValue` returns an array for `[...]`
  // or a block sequence. Flatten first so the old list-under-`port` form keeps
  // parsing; only a genuine disagreement is an error.
  const asList = (value) => (value === undefined ? [] : (Array.isArray(value) ? value : [value]));
  const numbers = (list, key) => list.map((item) => {
    const n = typeof item === 'number' ? item : Number(String(item).trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`egress policy line ${lineNo}: invalid port "${item}"`);
    return n;
  });
  // Each key is de-duplicated on its own: `ports: [80, 80]` says 80 once, and
  // comparing a de-duplicated list against a raw one would call that a conflict.
  const fromPorts = [...new Set(numbers(asList(rawPorts), 'ports'))];
  const fromPort = [...new Set(numbers(asList(rawPort), 'port'))];
  if (!fromPorts.length && !fromPort.length) throw new Error(`egress policy line ${lineNo}: port list cannot be empty`);
  if (!fromPort.length) return fromPorts;
  if (!fromPorts.length) return fromPort;
  // Both keys present. `ports` is the list, so it already covers everything the
  // rule says; a `port` whose value is in it adds nothing and is not a conflict
  // -- that is what the old code did too. A `port` value that is *not* in the
  // list is the case the old code threw away, and it is an error because either
  // the author meant two different things or wrote a port that never matches.
  const lost = fromPort.filter((n) => !fromPorts.includes(n));
  if (lost.length) {
    throw new Error(`egress policy line ${lineNo}: rule sets both "port" and "ports" with different ports ` +
      `("port" has ${lost.join(', ')}, which "ports" [${fromPorts.join(', ')}] does not)`);
  }
  return fromPorts;
}

function normalizeDomain(raw, lineNo) {
  const d = String(raw ?? '').trim().toLowerCase().replace(/\.+$/, '');
  // matchDomain refuses any host containing one of these characters, so a
  // pattern that carries one is accepted here and then never matches. Reject it
  // at parse time instead, the way `://` and `/` already are. A port belongs in
  // the rule's `ports` list, not in the domain.
  if (!d || /[\s/@?#:[\]]/.test(d) || d.includes('://') || d.includes('/')) throw new Error(`egress policy line ${lineNo}: invalid domain "${raw}"`);
  if (d.includes('*') && (!d.startsWith('*.') || d.slice(2).includes('*'))) {
    throw new Error(`egress policy line ${lineNo}: wildcard domain must be "*.example.com", got "${raw}"`);
  }
  return d;
}

function validateRule(rule, lineNo) {
  for (const key of Object.keys(rule)) {
    if (!RULE_KEYS.has(key)) throw new Error(`egress policy line ${lineNo}: unknown rule key "${key}"`);
  }
  const action = String(rule.action ?? '').trim().toLowerCase();
  if (!ACTIONS.has(action)) throw new Error(`egress policy line ${lineNo}: rule action must be "allow" or "deny"`);
  const hasDomain = rule.domain !== undefined && String(rule.domain).trim() !== '';
  const rawCidr = rule.cidr ?? rule.ip;
  const hasCidr = rawCidr !== undefined && String(rawCidr).trim() !== '';
  // Same hazard as `port`/`ports`: `cidr` and `ip` are two spellings of one
  // value, and `??` keeps the first. Compare what they parse to, not the text,
  // so the same network written two ways is not a conflict.
  if (hasCidr && rule.cidr !== undefined && rule.ip !== undefined) {
    const asCidr = parseCidr(rule.cidr);
    const asIp = parseCidr(rule.ip);
    if (!asCidr || !asIp || asCidr.network !== asIp.network || asCidr.mask !== asIp.mask) {
      throw new Error(`egress policy line ${lineNo}: rule sets both "cidr" and "ip" with different networks ("${rule.cidr}" vs "${rule.ip}")`);
    }
  }
  if (!hasDomain && !hasCidr) throw new Error(`egress policy line ${lineNo}: rule must specify "domain" or "cidr"/"ip"`);
  const domain = hasDomain ? normalizeDomain(rule.domain, lineNo) : null;
  const cidr = hasCidr ? parseCidr(rawCidr) : null;
  if (hasCidr && !cidr) throw new Error(`egress policy line ${lineNo}: invalid IPv4/CIDR "${rawCidr}"`);
  const ports = normalizePorts(rule.port, rule.ports, lineNo);
  const label = [domain, cidr?.raw, ports ? `:${ports.join(',')}` : null].filter(Boolean).join(' ');
  return { action, domain, cidr, ports, reason: rule.reason ? String(rule.reason) : null, label };
}

/** Parses and validates `.raytrace/egress.yaml`. */
export function parseEgressPolicy(text, { sourcePath = null } = {}) {
  const doc = { version: 1, mode: 'audit', default: 'allow', rules: [] };
  let inRules = false;
  let current = null;
  let currentLine = 0;
  let listKey = null;
  let listIndent = -1;
  const topKeys = new Set();
  const flush = () => {
    if (current) { doc.rules.push(validateRule(current, currentLine)); current = null; }
    listKey = null;
    listIndent = -1;
  };
  const assignRuleField = (k, v, indent, lineNo) => {
    if (Object.hasOwn(current, k)) throw new Error(`egress policy line ${lineNo}: duplicate rule key "${k}"`);
    if (v === '' && (k === 'ports' || k === 'port')) {
      current[k] = [];
      listKey = k;
      listIndent = indent;
    } else {
      listKey = null;
      listIndent = -1;
      current[k] = parseValue(v);
    }
  };

  for (const [idx, rawLine] of String(text ?? '').split(/\r?\n/).entries()) {
    const lineNo = idx + 1;
    const cleaned = stripComment(rawLine).replace(/\t/g, '  ');
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();
    const parseKv = (str) => {
      const colon = str.indexOf(':');
      if (colon <= 0) throw new Error(`egress policy line ${lineNo}: expected "key: value"`);
      return [str.slice(0, colon).trim(), str.slice(colon + 1).trim()];
    };

    if (indent === 0 && !trimmed.startsWith('-')) {
      flush();
      inRules = false;
      const [key, val] = parseKv(trimmed);
      if (!TOP_KEYS.has(key)) throw new Error(`egress policy line ${lineNo}: unknown key "${key}"`);
      if (topKeys.has(key)) throw new Error(`egress policy line ${lineNo}: duplicate key "${key}"`);
      topKeys.add(key);
      if (key === 'rules') {
        if (val && val !== '[]') throw new Error(`egress policy line ${lineNo}: "rules" must be a list`);
        inRules = true;
      } else doc[key] = parseScalar(val);
    } else if (!inRules) {
      throw new Error(`egress policy line ${lineNo}: unexpected indentation outside "rules"`);
    } else if (trimmed.startsWith('-')) {
      const afterDash = trimmed.slice(1).trim();
      if (current && listKey && (indent > listIndent || (indent === listIndent && !afterDash.includes(':')))) {
        if (!afterDash) throw new Error(`egress policy line ${lineNo}: expected list item value`);
        current[listKey].push(parseScalar(afterDash));
        continue;
      }
      flush();
      current = {};
      currentLine = lineNo;
      if (afterDash) {
        const [k, v] = parseKv(afterDash);
        assignRuleField(k, v, indent, lineNo);
      }
    } else {
      if (!current) throw new Error(`egress policy line ${lineNo}: expected "-" for rule item`);
      const [k, v] = parseKv(trimmed);
      assignRuleField(k, v, indent, lineNo);
    }
  }
  flush();

  const mode = String(doc.mode).toLowerCase();
  if (!MODES.has(mode)) throw new Error(`egress policy: mode must be "enforce" or "audit" (got "${doc.mode}")`);
  const fallback = String(doc.default).toLowerCase();
  if (!ACTIONS.has(fallback)) throw new Error(`egress policy: default must be "allow" or "deny" (got "${doc.default}")`);
  const warnings = mode === 'enforce' ? ['mode "enforce" is not active yet: egress connections are not blocked and always report enforced: false.'] : [];
  return { version: Number(doc.version) || 1, mode, default: fallback, rules: doc.rules, warnings, sourcePath };
}

/** Finds `.raytrace/egress.yaml` (or `RAYTRACE_EGRESS_POLICY`). */
export function discoverEgressPolicyPath({ projectRoot = process.cwd(), explicitPath = null, env = process.env } = {}) {
  if (explicitPath) return resolve(projectRoot, explicitPath);
  if (env.RAYTRACE_EGRESS_POLICY) return resolve(projectRoot, env.RAYTRACE_EGRESS_POLICY);
  for (const name of ['egress.yaml', 'egress.yml']) {
    const candidate = join(projectRoot, '.raytrace', name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function loadEgressPolicy(options = {}) {
  const policyPath = discoverEgressPolicyPath(options);
  if (!policyPath) return null;
  if (!existsSync(policyPath)) throw new Error(`Egress policy file not found: ${policyPath}`);
  return parseEgressPolicy(readFileSync(policyPath, 'utf8'), { sourcePath: policyPath });
}

export function matchDomain(pattern, host) {
  const clean = String(host ?? '').trim().toLowerCase().replace(/\.+$/, '');
  if (!pattern || !clean || /[\s/@?#:[\]]/.test(clean) || clean.startsWith('.') || clean.includes('..')) return false;
  if (!pattern.startsWith('*.')) return clean === pattern;
  const suffix = pattern.slice(2);
  return clean.endsWith(`.${suffix}`) && clean.length > suffix.length + 1;
}

export function matchCidr(cidr, ip) {
  const parsed = parseIpv4(ip);
  return parsed !== null && Boolean(cidr) && ((parsed & cidr.mask) >>> 0) === cidr.network;
}

function splitDestination(dest) {
  const raw = String(dest ?? '').trim();
  const bracketed = /^\[([^\]]+)\]:(\d{1,5})$/.exec(raw);
  const mappedPort = !bracketed ? /^(::ffff:(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]{1,4}:[0-9a-f]{1,4})):(\d{1,5})$/i.exec(raw) : null;
  const hostPort = !bracketed && !mappedPort ? /^([^:\s]+):(\d{1,5})$/.exec(raw) : null;
  const match = bracketed || mappedPort || hostPort;
  const target = match ? match[1] : raw;
  const port = match ? Number(match[2]) : null;
  return parseIpv4(target) !== null ? { host: null, ip: target, port } : { host: target, ip: null, port };
}

/** Evaluates `{ host, ip, port }` against `policy` (first match wins). */
export function evaluateEgress(policy, { host = null, ip = null, port = null } = {}) {
  const mode = policy?.mode ?? 'audit';
  const fallback = policy?.default ?? 'allow';
  for (const rule of policy?.rules ?? []) {
    if (rule.domain && !matchDomain(rule.domain, host)) continue;
    if (rule.cidr && !matchCidr(rule.cidr, ip)) continue;
    if (rule.ports && (port == null || !rule.ports.includes(Number(port)))) continue;
    const deny = rule.action === 'deny';
    return { destination: host || ip || '', host, ip, port, action: rule.action, mode, would_block: deny, enforced: false, rule: rule.label, source: 'policy', reason: rule.reason };
  }
  const deny = fallback === 'deny';
  return { destination: host || ip || '', host, ip, port, action: fallback, mode, would_block: deny, enforced: false, rule: 'default', source: 'default', reason: null };
}

/** Destinations the sandbox's firewall refused: engine.py marks such a
 * connection `refused_by_policy` on the fact, the one witness a rule acted. */
export function refusedByPolicy(activityFacts = []) {
  return (activityFacts ?? []).filter((fact) => fact?.kind === 'network'
    && fact?.outcomes && Number(fact.outcomes.refused_by_policy) > 0)
    .map((fact) => String(fact.subject));
}

/** Evaluates the destinations a call connected to against `egressPolicy`.
 *
 * Only connections: a lookup is how one gets its host, carries no port, and
 * `default: deny` would flag it just because a port-scoped allow cannot match.
 * A connection no lookup named is judged by its address, falling to `default`. */
export function evaluateCallEgressViolations({ network = [], activityFacts = [], egressPolicy } = {}) {
  if (!egressPolicy) return [];
  // Preserve structured { host, ips, port } from network activity facts so CIDR
  // deny rules still match when a DNS hostname is also present (e.g. DNS
  // rebinding to 169.254.169.254), and exclude local `listen` sockets.
  const targets = new Map();
  const listenSubjects = new Set();
  const addTarget = (subject, { host = null, ips = [], port = null }) => {
    let entry = targets.get(subject);
    if (!entry) { entry = { host, ips: new Set(), port }; targets.set(subject, entry); }
    if (!entry.host && host) entry.host = host;
    if (entry.port == null && port != null) entry.port = port;
    for (const ip of ips) if (ip) entry.ips.add(String(ip));
  };
  for (const fact of activityFacts ?? []) {
    if (fact?.kind !== 'network' || !fact?.subject) continue;
    const subject = String(fact.subject);
    if (fact.effect === 'listen') { listenSubjects.add(subject); continue; }
    const parsed = splitDestination(subject);
    const ips = [];
    if (fact.ip) ips.push(fact.ip);
    if (Array.isArray(fact.addresses)) ips.push(...fact.addresses);
    if (!ips.length && parsed.ip) ips.push(parsed.ip);
    addTarget(subject, { host: fact.host ?? parsed.host, ips, port: fact.port ?? parsed.port });
  }
  for (const dest of network ?? []) {
    if (!dest) continue;
    const subject = String(dest);
    if (targets.has(subject) || listenSubjects.has(subject)) continue;
    const parsed = splitDestination(subject);
    addTarget(subject, { host: parsed.host, ips: parsed.ip ? [parsed.ip] : [], port: parsed.port });
  }

  const violations = [];
  const seen = new Set();
  for (const [subject, entry] of targets) {
    const ipList = entry.ips.size ? [...entry.ips] : [null];
    for (const ip of ipList) {
      const decision = evaluateEgress(egressPolicy, { host: entry.host, ip, port: entry.port });
      if (!decision.would_block) continue;
      const key = JSON.stringify([subject, decision.rule]);
      if (seen.has(key)) continue;
      seen.add(key);
      violations.push({
        destination: subject,
        action: egressPolicy.mode === 'audit' ? 'audit' : 'deny',
        would_block: true,
        enforced: decision.enforced,
        rule: decision.rule,
        reason: decision.reason,
      });
    }
  }
  return violations;
}
