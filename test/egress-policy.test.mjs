import test from 'node:test';
test('rejects duplicate egress keys instead of silently replacing deny rules', () => {
  assert.throws(() => parseEgressPolicy('default: deny\ndefault: allow\nrules: []\n'), /line 2: duplicate key "default"/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: deny\n    action: allow\n    domain: example.com\n'), /line 3: duplicate rule key "action"/);
  assert.throws(() => parseEgressPolicy('rules: []\nrules: []\n'), /line 2: duplicate key "rules"/);
  const valid = parseEgressPolicy('rules:\n  - action: deny\n    domain: example.com\n    ports:\n      - 80\n      - 443\n  - action: allow\n    domain: other.example\n');
  assert.equal(valid.rules.length, 2);
  assert.deepEqual(valid.rules[0].ports, [80, 443]);
});
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverEgressPolicyPath, evaluateCallEgressViolations, evaluateEgress, loadEgressPolicy, parseEgressPolicy, refusedByPolicy } from '../src/egress-policy.mjs';

test('egress reports apply CIDR rules to resolved addresses without dropping host context', () => {
  const policy = parseEgressPolicy('mode: audit\ndefault: allow\nrules:\n  - action: deny\n    cidr: 10.0.0.0/8\n');
  const facts = [{ kind: 'network', subject: 'api.example.test:443', host: 'api.example.test', ip: '10.2.3.4', port: 443 }];
  const violations = evaluateCallEgressViolations({ network: ['api.example.test:443'], activityFacts: facts, egressPolicy: policy });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].destination, 'api.example.test:443');
  assert.equal(violations[0].rule, '10.0.0.0/8');
  facts.push({ ...facts[0], ip: '192.0.2.1' }, { ...facts[0], ip: '10.5.6.7' });
  assert.equal(evaluateCallEgressViolations({ activityFacts: facts, egressPolicy: policy }).length, 1);
  const allowFirst = parseEgressPolicy('mode: audit\ndefault: allow\nrules:\n  - action: allow\n    domain: api.example.test\n  - action: deny\n    cidr: 10.0.0.0/8\n');
  assert.equal(evaluateCallEgressViolations({ activityFacts: facts, egressPolicy: allowFirst }).length, 0);
});
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { localEgressResolver } from '../src/traces.mjs';
import { sandboxFactPage } from '../proxy/gvisor-forwarder.mjs';

test('parseEgressPolicy defaults to audit, warns on enforce, and rejects invalid rules', () => {
  const def = parseEgressPolicy('rules:\n  - action: allow\n    domain: "*.github.com"\n    ports: [80, 443]\n  - action: deny\n    cidr: 169.254.169.254/32\n    reason: block metadata\n');
  assert.equal(def.mode, 'audit');
  assert.deepEqual(def.warnings, []);
  assert.deepEqual(def.rules[0].ports, [80, 443]);
  assert.equal(def.rules[1].reason, 'block metadata');

  const enf = parseEgressPolicy('mode: enforce\ndefault: deny\nrules: []\n');
  assert.equal(enf.warnings.length, 1);
  assert.match(enf.warnings[0], /not active yet/);

  assert.throws(() => parseEgressPolicy('mode: invalid\n'), /mode must be/);
  assert.throws(() => parseEgressPolicy('default: maybe\n'), /default must be/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: block\n    domain: a.com\n'), /action must be/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: allow\n'), /must specify "domain" or "cidr"/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: allow\n    cidr: 999.1.1.1/24\n'), /invalid IPv4\/CIDR/);
  assert.throws(() => parseEgressPolicy('rules:\n  - action: allow\n    domain: "a.*.com"\n'), /wildcard domain/);
});

test('a domain that can never match is rejected at parse time, not silently ignored', () => {
  // matchDomain refuses a host containing any of these characters, so a rule
  // written with a port (or a scheme, or a path) parsed cleanly and then never
  // matched anything. That is invisible under default: allow, where the lost
  // rule looks exactly like a destination nobody tried.
  const reject = [
    'evil.example.com:443',   // a port belongs in `ports:`, not the domain
    'user@evil.example.com',
    '[::1]',
    'evil.example.com/path',
    'https://evil.example.com',
  ];
  for (const domain of reject) {
    assert.throws(
      () => parseEgressPolicy(`rules:\n  - action: deny\n    domain: "${domain}"\n`),
      /invalid domain/,
      `${domain} must be rejected`,
    );
  }
  // Real hosts still parse.
  for (const domain of ['evil.example.com', '*.example.com', '10.0.0.1']) {
    assert.equal(parseEgressPolicy(`rules:\n  - action: deny\n    domain: "${domain}"\n`).rules.length, 1, domain);
  }
  // The documented way to scope a port keeps working, and it blocks.
  const byPort = parseEgressPolicy('default: allow\nrules:\n  - action: deny\n    domain: evil.example.com\n    ports: [443]\n');
  assert.equal(evaluateEgress(byPort, { host: 'evil.example.com', port: 443 }).would_block, true);
});

test('evaluateEgress always sets enforced: false and flags unresolved IPs under domain-allow + default: deny', () => {
  const policy = parseEgressPolicy('mode: enforce\ndefault: deny\nrules:\n  - action: deny\n    cidr: 10.0.0.0/8\n    reason: private network\n  - action: allow\n    domain: "*.github.com"\n    port: 443\n');
  assert.equal(evaluateEgress(policy, { host: 'api.github.com', port: 443 }).action, 'allow');
  assert.equal(evaluateEgress(policy, { host: 'github.com', port: 443 }).action, 'deny');
  assert.equal(evaluateEgress(policy, { host: 'api.github.com', port: 80 }).action, 'deny');

  const priv = evaluateEgress(policy, { ip: '10.42.0.5' });
  assert.equal(priv.action, 'deny');
  assert.equal(priv.would_block, true);
  assert.equal(priv.enforced, false);
  assert.equal(priv.reason, 'private network');

  // Unresolved IP fallback (collector had no DNS host): falls through domain allow-list to default: deny
  const unresolvedIp = evaluateEgress(policy, { ip: '93.184.216.34', port: 443 });
  assert.equal(unresolvedIp.action, 'deny');
  assert.equal(unresolvedIp.source, 'default');
  assert.equal(unresolvedIp.would_block, true);
  assert.equal(unresolvedIp.enforced, false);
});

test('the local store judges the connections its sandbox reported, and stays empty when none arrived', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-egress-'));
  let store = null;
  t.after(() => { store?.close(); rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(dir, '.raytrace'), { recursive: true });
  const yamlPath = join(dir, '.raytrace', 'egress.yaml');
  writeFileSync(yamlPath, 'mode: audit\ndefault: deny\nrules:\n  - action: allow\n    domain: api.anthropic.com\n');

  assert.equal(discoverEgressPolicyPath({ projectRoot: dir, env: {} }), yamlPath);
  const loaded = loadEgressPolicy({ projectRoot: dir, env: {} });
  const direct = evaluateCallEgressViolations({ network: ['api.anthropic.com', 'evil.example:443', '93.184.216.34:443'], egressPolicy: loaded });
  assert.deepEqual(direct.map((v) => v.destination), ['evil.example:443', '93.184.216.34:443']);
  assert.equal(direct.every((v) => v.action === 'audit' && v.would_block && !v.enforced), true);

  // Real local SQLite store (no wrapper/stub), empty of activity: no facts
  // arrived, so nothing is blamed on the call -- [] and not a guess.
  store = openEvidenceStore(join(dir, 'evidence.db'));
  const ts = Date.now(), sid = 'rtp-' + 'a1b2c3d4'.repeat(4);
  store.recordExchange({
    event_type: 'model.exchange', span_id: 'ex_egress_1', trace_id: 'turn_egress_1', session_id: sid,
    session_started_at: new Date(ts - 1000).toISOString(), provider: 'anthropic', route: '/v1/messages', method: 'POST',
    timestamp: new Date(ts).toISOString(), completed_at: new Date(ts + 500).toISOString(),
    metrics: { cost: null, input_tokens: 10, output_tokens: 20 },
    request: { headers: {}, bytes: 50, sha256: 'r1', payload: { model: 'claude-sonnet-4', input: [{ role: 'user', type: 'message', content: 'fetch' }] } },
    response: { status: 200, headers: {}, bytes: 100, sha256: 's1', payload: { output: [{ type: 'function_call', call_id: 'c_net', name: 'Bash', arguments: '{"command":"curl https://blocked.invalid"}' }] } },
  });
  const [localTrace] = await readTraces(store, { projectRoot: dir, includeHistory: true, includeActivity: true });
  assert.deepEqual(localTrace.callVerifications[0].egress_violations, []);
  assert.equal(localTrace.callVerifications[0].network.length, 0);
  // Non-sandbox sessions return empty immediately without scanning runtime_events.
  assert.equal(store.activityFactsForCalls(['c_net'], { sessionId: 'host_session' }).size, 0);

  // Now the sandbox reports what it connected to (via sandboxFactPage, and with
  // a growing fact row): the same real store keeps only the newest per fact_id.
  const at = String(ts * 1e6), page = sandboxFactPage({ facts: [
    { id: 1, fact_id: 'n1', kind: 'network', name: 'blocked.invalid', port: 443, call_id: 'c_net', outcomes: { refused_by_policy: 1 }, last_ns: at },
    { id: 2, fact_id: 'n2', kind: 'network', ip: '93.184.216.34', port: 8443, call_id: 'c_net', last_ns: at },
    { id: 3, fact_id: 'n3', kind: 'dns', name: 'api.anthropic.com', addresses: ['1.2.3.4'], call_id: 'c_net', last_ns: at },
    { id: 4, fact_id: 'n4', kind: 'network', name: 'api.anthropic.com', ip: '1.2.3.4', port: 443, call_id: 'c_net', last_ns: at },
    { id: 5, fact_id: 'n1', kind: 'network', name: 'blocked.invalid', port: 443, call_id: 'c_net', outcomes: { refused_by_policy: 3 }, last_ns: at },
  ] });
  assert.equal(store.recordActivityFacts({ containerId: 'c'.repeat(64), projectId: sid, facts: page.facts }), 5);
  // A page re-read after a restart carries facts already kept: no second row.
  assert.equal(store.recordActivityFacts({ containerId: 'c'.repeat(64), projectId: sid, facts: page.facts.slice(0, 1) }), 0);
  const [traced] = await readTraces(store, { projectRoot: dir, includeHistory: true, includeActivity: true });
  const call = traced.callVerifications[0];
  assert.deepEqual(call.network.slice().sort(), ['93.184.216.34:8443', 'api.anthropic.com:443', 'blocked.invalid:443']);
  assert.equal(call.activity.some((a) => a.kind === 'dns' && a.subject === 'api.anthropic.com'), true);
  assert.equal(call.activity.find((a) => a.kind === 'network' && a.subject === 'blocked.invalid:443').outcomes.refused_by_policy, 3);
  assert.deepEqual(call.egress_violations.map((v) => v.destination).sort(), ['93.184.216.34:8443', 'blocked.invalid:443']);
  assert.equal(call.egress_violations.every((v) => v.action === 'audit' && !v.enforced), true);
  assert.deepEqual([traced.egress_policy.violations, traced.egress_policy.enforced], [2, false]);
  // Supplied by a resolver (as the proxy does for a sandbox), the same facts are
  // judged by the policy the project's file names -- the wiring, end to end.
  const policy = parseEgressPolicy('mode: audit\ndefault: deny\nrules:\n  - action: allow\n    domain: api.anthropic.com\n    port: 443\n');
  const [resolved] = await readTraces(store, { includeHistory: true, includeActivity: true, egressForSandbox: () => policy });
  assert.deepEqual([resolved.egress_policy.mode, resolved.egress_policy.denied],
    ['audit', ['blocked.invalid:443', '93.184.216.34:8443']]);
});

test('a refused connection is evidence the policy acted, and a policy alone blocks nothing', () => {
  const policy = parseEgressPolicy('mode: enforce\ndefault: deny\nrules:\n  - action: allow\n    domain: api.anthropic.com\n    port: 443\n');
  const facts = [{ kind: 'network', subject: 'evil.example:443' },
    { kind: 'network', subject: '169.254.169.254:80', outcomes: { refused_by_policy: 2 } }];
  // Parsed, and nothing else: the mode alone blocks nothing.
  assert.equal(evaluateCallEgressViolations({ activityFacts: facts, egressPolicy: policy }).every((v) => !v.enforced), true);
  assert.deepEqual(refusedByPolicy(facts), ['169.254.169.254:80']);
});

test('sandboxFactPage preserves engine.py host/effect, keeps null ports null, and advances cursor without resetting to 0', () => {
  // Empty tail page (next_after: null) must NOT reset cursor to 0.
  const empty = sandboxFactPage({ facts: [], next_after: null, latest: 42 });
  assert.equal(empty.after, null);
  assert.equal(empty.latest, 42);
  assert.deepEqual(empty.facts, []);

  // File facts still advance `after`, while network facts preserve `host`, `effect`, and null `port`.
  const mixed = sandboxFactPage({
    facts: [
      { id: 1001, fact_id: 'f1', kind: 'file', path: 'src/app.js' },
      { id: 1002, fact_id: 'n1', kind: 'network', host: 'evil.example', ip: '93.184.216.34', port: 443, effect: 'connect', call_id: 'c1' },
      { id: 1003, fact_id: 'n2', kind: 'network', ip: '127.0.0.1', port: 3000, effect: 'listen', call_id: 'c1' },
      { id: 1004, fact_id: 'n3', kind: 'network', ip: '1.2.3.4', port: null, effect: 'connect', call_id: 'c1' },
      { id: 1005, fact_id: 'f2', kind: 'file', path: 'README.md' },
    ],
    next_after: null,
    latest: 1005,
  });
  assert.equal(mixed.after, 1005);
  assert.equal(mixed.facts.length, 3);
  assert.equal(mixed.facts[0].host, 'evil.example');
  assert.equal(mixed.facts[0].effect, 'connect');
  assert.equal(mixed.facts[1].effect, 'listen');
  assert.equal(mixed.facts[2].port, null);
});

test('evaluateCallEgressViolations enforces CIDR denies with DNS hostnames, IPv6-mapped IPv4, ignores listen sockets, and rejects malformed domains', () => {
  const policy = parseEgressPolicy([
    'mode: audit',
    'default: deny',
    'rules:',
    '  - action: deny',
    '    cidr: 169.254.169.254/32',
    '    reason: block metadata',
    '  - action: deny',
    '    cidr: 127.0.0.0/8',
    '    reason: loopback',
    '  - action: allow',
    '    domain: "*.example.com"',
    '    port: 80',
  ].join('\n'));

  // DNS rebinding / multi-A: allowed domain resolving to denied metadata IP must still be flagged.
  const rebind = evaluateCallEgressViolations({
    network: ['sub.example.com:80'],
    activityFacts: [
      { kind: 'network', effect: 'connect', subject: 'sub.example.com:80', host: 'sub.example.com', ip: '93.184.216.34', addresses: ['93.184.216.34', '169.254.169.254'], port: 80 },
      // Local listen socket must NOT be treated as outbound egress.
      { kind: 'network', effect: 'listen', subject: '127.0.0.1:3000', ip: '127.0.0.1', port: 3000 },
    ],
    egressPolicy: policy,
  });
  assert.equal(rebind.length, 1);
  assert.equal(rebind[0].destination, 'sub.example.com:80');
  assert.equal(rebind[0].reason, 'block metadata');

  // IPv6-mapped IPv4 (dotted-quad, hex, and bracketed) still matches IPv4 CIDR deny rules.
  const allowDefault = parseEgressPolicy('mode: audit\ndefault: allow\nrules:\n  - action: deny\n    cidr: 169.254.169.254/32\n  - action: deny\n    cidr: 127.0.0.0/8\n');
  assert.equal(evaluateEgress(allowDefault, { ip: '::ffff:169.254.169.254', port: 80 }).would_block, true);
  assert.equal(evaluateEgress(allowDefault, { ip: '::ffff:a9fe:a9fe', port: 80 }).would_block, true);
  assert.equal(evaluateCallEgressViolations({ network: ['[::ffff:127.0.0.1]:80', '::ffff:169.254.169.254:80'], egressPolicy: allowDefault }).length, 2);

  // Malformed URL userinfo / paths / empty labels must NOT match wildcard domain allowlists.
  for (const trick of ['https://evil.com@sub.example.com', 'evil.com/.example.com', '..example.com']) {
    assert.equal(evaluateEgress(policy, { host: trick, port: 80 }).would_block, true, trick);
  }
});

test('parseEgressPolicy supports multi-line YAML ports lists across indented and flat sequences', () => {
  const policy = parseEgressPolicy([
    'mode: audit',
    'default: deny',
    'rules:',
    '  - action: allow',
    '    domain: "*.github.com"',
    '    ports: # web ports',
    '      - 80',
    '      - 443',
    '    reason: github web',
    '  - action: allow',
    '    domain: registry.npmjs.org',
    '    ports:',
    '    - 443',
    '  - action: deny',
    '    cidr: 10.0.0.0/8',
  ].join('\n'));

  assert.equal(policy.rules.length, 3);
  assert.deepEqual(policy.rules[0].ports, [80, 443]);
  assert.equal(policy.rules[0].reason, 'github web');
  assert.deepEqual(policy.rules[1].ports, [443]);
  assert.equal(policy.rules[2].cidr.raw, '10.0.0.0/8');
  assert.equal(evaluateEgress(policy, { host: 'api.github.com', port: 443 }).action, 'allow');
  assert.equal(evaluateEgress(policy, { host: 'api.github.com', port: 22 }).action, 'deny');
  assert.equal(evaluateEgress(policy, { host: 'registry.npmjs.org', port: 443 }).action, 'allow');

  assert.throws(() => parseEgressPolicy('rules:\n  - action: allow\n    domain: a.com\n    ports:\n'), /port list cannot be empty/);
});

test('a policy that will not parse is reported on the trace instead of reading as clean', async () => {
  // A resolver used to swallow the parse error and answer null, which the trace
  // read as "no policy". The run then reported zero violations, and the reason —
  // a malformed .raytrace/egress.yaml — was nowhere. `localEgressResolver` now
  // answers { error } and `readTraces` puts it on the trace.
  const dir = mkdtempSync(join(tmpdir(), 'egress-error-'));
  let store = null;
  try {
    store = await openEvidenceStore(join(dir, 'evidence.db'), { provider: 'anthropic' });
    const sid = 'rtp-' + 'e'.repeat(32);
    store.recordExchange({
      event_type: 'model.exchange', trace_id: sid, session_id: sid, span_id: 'e1',
      timestamp: new Date(Date.UTC(2026, 0, 15, 10)).toISOString(),
      completed_at: new Date(Date.UTC(2026, 0, 15, 10, 0, 1)).toISOString(),
      provider: 'anthropic', route: '/v1/messages', method: 'POST',
      request: { headers: {}, bytes: 10, sha256: 'rq', payload: { model: 'claude', messages: [{ role: 'user', content: 'go' }] } },
      response: { status: 200, headers: {}, bytes: 20, sha256: 'rs',
        payload: { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } } },
    });

    // The resolver signalling "found a file, could not read it".
    const [viaError] = await readTraces(store, { includeHistory: true,
      egressForSandbox: () => ({ error: 'egress policy line 3: invalid domain "https://x.test"' }) });
    // Its own key: `egress_policy` is an EgressSummary and the dashboard reads
    // destinations.length off it unguarded, so it must stay unset here.
    assert.match(viaError.egress_policy_error, /invalid domain/);
    assert.equal(viaError.egress_policy, undefined);

    // A resolver that legitimately has no policy stays silent on both keys.
    const [viaNull] = await readTraces(store, { includeHistory: true, egressForSandbox: () => null });
    assert.equal(viaNull.egress_policy, undefined);
    assert.equal(viaNull.egress_policy_error, undefined);

    // And the local resolver keeps the message rather than dropping it.
    mkdirSync(join(dir, '.raytrace'), { recursive: true });
    writeFileSync(join(dir, '.raytrace/egress.yaml'),
      'default: allow\nrules:\n  - action: deny\n    domain: "https://evil.test"\n');
    const resolve = localEgressResolver({ boxes: {}, cwd: dir });
    assert.match(resolve(null).error, /invalid domain/);
  } finally {
    store?.close(); // Windows cannot delete the temp dir while SQLite holds it open.
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a rule that sets both aliases keeps both, and refuses to drop one', () => {
  // `port`/`ports` and `cidr`/`ip` are two spellings of one value, so a rule
  // normally carries one. When it carried both, the second was silently ignored:
  // `port: 80` with `ports: [443]` kept only 443. For a deny rule that means it
  // quietly stopped denying what its author wrote.
  const rule = (body) => `rules:\n  - action: deny\n${body}`;

  // `port` accepts a list too, inline and as a block. It did before, and it
  // still must: a change here would turn a working policy into a parse error,
  // and a parse error drops the whole policy.
  assert.deepEqual(parseEgressPolicy(rule('    domain: a.com\n    port: [80, 443]\n')).rules[0].ports, [80, 443]);
  assert.deepEqual(parseEgressPolicy(rule('    domain: a.com\n    port:\n      - 80\n      - 443\n')).rules[0].ports, [80, 443]);
  assert.deepEqual(parseEgressPolicy(rule('    domain: a.com\n    port: 80\n')).rules[0].ports, [80]);
  assert.deepEqual(parseEgressPolicy(rule('    domain: a.com\n    ports: [80, 443]\n')).rules[0].ports, [80, 443]);
  assert.deepEqual(parseEgressPolicy(rule('    domain: a.com\n    ports: 443\n')).rules[0].ports, [443]);

  // `ports` is the list, so a `port` it already contains adds nothing.
  assert.deepEqual(parseEgressPolicy(rule('    domain: a.com\n    port: 80\n    ports: [80, 443]\n')).rules[0].ports, [80, 443]);
  assert.deepEqual(parseEgressPolicy(rule('    domain: a.com\n    port: [80, 443]\n    ports: [80, 443]\n')).rules[0].ports, [80, 443]);
  // A duplicate inside one key is that key saying 80 once, not a conflict.
  assert.deepEqual(parseEgressPolicy(rule('    domain: a.com\n    ports: [80, 80]\n')).rules[0].ports, [80]);
  assert.deepEqual(parseEgressPolicy(rule('    domain: a.com\n    port: 80\n    ports: [80, 80]\n')).rules[0].ports, [80]);

  // A `port` value the list does not contain is the case the old code threw
  // away, and the error names it.
  assert.throws(() => parseEgressPolicy(rule('    domain: a.com\n    port: 80\n    ports: [443]\n')),
    /line 2: rule sets both "port" and "ports" with different ports \("port" has 80/);
  assert.throws(() => parseEgressPolicy(rule('    domain: a.com\n    port: 443\n    ports: [80, 80]\n')),
    /"port" has 443/);
  assert.throws(() => parseEgressPolicy(rule('    domain: a.com\n    port: [80, 443]\n    ports: [80]\n')),
    /"port" has 443/);

  // `cidr` / `ip`, compared by what they parse to rather than by text.
  assert.throws(() => parseEgressPolicy(rule('    cidr: 10.0.0.0/8\n    ip: 192.168.0.0/16\n')),
    /line 2: rule sets both "cidr" and "ip"/);
  assert.equal(parseEgressPolicy(rule('    cidr: 10.0.0.0/8\n    ip: 10.0.0.0/8\n')).rules[0].cidr.network,
    parseEgressPolicy(rule('    cidr: 10.0.0.0/8\n')).rules[0].cidr.network);
  assert.equal(parseEgressPolicy(rule('    cidr: 10.1.2.3/32\n    ip: 10.1.2.3\n')).rules[0].cidr.raw, '10.1.2.3/32');
});

test('RT-BUG-070: formatTraceMarkdown and exportCommand report egress_policy_error consistently with JSON and HTML', async () => {
  const { formatTraceMarkdown, formatTraceJson } = await import('../src/export.mjs');
  const { formatTraceHtml } = await import('../src/export-html.mjs');
  const errorMsg = 'egress policy line 2: `bad` rule\nwith newline';
  const baseTrace = {
    id: 'trace-egress-md',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    status: 'completed',
    title: 'Check egress warning',
    startedAt: '2026-12-13T00:00:00.000Z',
    requests: [],
    events: [],
    callVerifications: [],
  };

  // Unreadable policy with zero destinations.
  const noDestErr = formatTraceMarkdown({ ...baseTrace, egress_policy_error: errorMsg });
  assert.match(noDestErr, /## Network destinations/);
  assert.match(noDestErr, /egress policy unreadable/);
  assert.match(noDestErr, /not judged against any egress policy/i);
  assert.match(noDestErr, /egress policy line 2:/);
  assert.doesNotMatch(noDestErr, /line 2: `bad` rule\nwith newline/);

  // Unreadable policy with recorded destinations.
  const withDestErr = formatTraceMarkdown({
    ...baseTrace,
    egress_policy_error: errorMsg,
    callVerifications: [{ call_id: 'c1', name: 'Bash', network: ['api.example.com'] }],
  });
  assert.match(withDestErr, /egress policy unreadable/);
  assert.match(withDestErr, /api\.example\.com/);

  // Valid policy and absent policy do not emit unreadable warning.
  const validMd = formatTraceMarkdown({
    ...baseTrace,
    egress_policy: { mode: 'audit', rules: 1, default: 'allow', destinations: ['api.example.com'], denied: [], violations: 0 },
    callVerifications: [{ call_id: 'c1', name: 'Bash', network: ['api.example.com'] }],
  });
  assert.doesNotMatch(validMd, /egress policy unreadable/);
  const absentMd = formatTraceMarkdown(baseTrace);
  assert.doesNotMatch(absentMd, /## Network destinations/);

  // JSON and HTML remain consistent and unchanged.
  const jsonOut = JSON.parse(formatTraceJson({ ...baseTrace, egress_policy_error: errorMsg }));
  assert.equal(jsonOut.trace.egress_policy_error, errorMsg);
  const htmlOut = formatTraceHtml({ ...baseTrace, egress_policy_error: errorMsg });
  assert.match(htmlOut, /egress policy unreadable/);
});

test('parseEgressPolicy accepts trailing commas in inline port lists', () => {
  const policy = parseEgressPolicy(`version: 1
mode: audit
default: deny
rules:
  - action: allow
    domain: api.example.com
    ports: [80, 443,]
`);
  assert.deepEqual(policy.rules[0].ports, [80, 443]);
});
