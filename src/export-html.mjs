/**
 * `raytrace export <trace-id> --format html`: one recorded session as a single
 * HTML file you can attach to a bug report, a PR or an email.
 *
 * The file has to work on its own, offline, forever. So:
 * - all CSS is inline and there is no script, no image and no font to load;
 * - a Content-Security-Policy of default-src 'none' stops the browser from
 *   fetching anything, even if some captured text slipped past the escaping;
 * - every piece of captured text goes through escapeHtml(), which escapes all
 *   five HTML-special characters, so a prompt can't turn into markup.
 * Collapsible sections use <details>, which needs no JavaScript.
 */

import { claimWarnings } from './claim-warnings.mjs';
import { netFileChanges } from './report.mjs';
import { safeSlice } from './text-safe.mjs';

const VERSION = '1.0.0';
// One tool output can be megabytes (a test log, a file dump). Keep the report
// readable and small enough to attach; the full text stays in the JSON export.
const MAX_BLOCK = 20_000;

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function asText(value) {
  if (value == null) return '';
  if (typeof value === 'string') {
    // Tool arguments arrive as JSON strings; show them pretty-printed.
    try { const parsed = JSON.parse(value); if (parsed && typeof parsed === 'object') return JSON.stringify(parsed, null, 2); } catch { /* plain text */ }
    return value;
  }
  return JSON.stringify(value, null, 2);
}

function block(value) {
  const text = asText(value);
  if (!text) return '';
  const cut = text.length > MAX_BLOCK;
  const shown = cut ? safeSlice(text, MAX_BLOCK) : text;
  const note = cut ? `<p class="muted">Showing the first ${MAX_BLOCK.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters. The JSON export has the rest.</p>` : '';
  return `<pre>${escapeHtml(shown)}</pre>${note}`;
}

function parseRaw(raw) {
  if (!raw) return null;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}

function formatDuration(startedAt, endedAt) {
  const ms = Date.parse(endedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)} s`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  return `${minutes} min ${totalSeconds % 60} s`;
}

/** Totals across every model request in the trace. Cost stays null (shown as
 * "unknown") when no request reported one, so a missing price never reads as $0. */
export function traceTotals(trace) {
  let cost = null; let input = 0; let output = 0; let hasTokens = false;
  for (const r of trace.requests ?? []) {
    if (r.cost != null) cost = (cost ?? 0) + r.cost;
    if (r.input_tokens != null) { input += r.input_tokens; hasTokens = true; }
    if (r.output_tokens != null) { output += r.output_tokens; hasTokens = true; }
  }
  return { cost, input, output, hasTokens, duration: formatDuration(trace.startedAt, trace.endedAt) };
}

function statusClass(status) {
  const s = String(status ?? '').toLowerCase();
  if (/fail|error|not_executed|blocked/.test(s)) return 'bad';
  if (/complete|success|verified|^ok$|done/.test(s)) return 'good';
  return 'neutral';
}

function badge(text, status = text) {
  return `<span class="badge ${statusClass(status)}">${escapeHtml(text || 'unknown')}</span>`;
}

const TOOL_EVENT_TYPES = new Set([
  'tool_use',
  'tool_result',
  'function_call',
  'function_call_output',
  'custom_tool_call',
  'custom_tool_call_output',
]);

/** Extracts Call ID and body payload for timeline events, avoiding non-tool `raw.id` leakage (`rs_*`, `msg_*`). */
export function timelineEventDetails(ev, raw) {
  if (!raw || typeof raw !== 'object') return { callId: null, isResult: false, resultBody: undefined, argBody: undefined };
  const isResult = Boolean(
    ev?.title?.startsWith('Tool result')
    || raw.type === 'tool_result'
    || raw.type === 'function_call_output'
    || raw.type === 'custom_tool_call_output'
    || raw.role === 'tool'
    || raw.output !== undefined,
  );
  const isTool = Boolean(isResult || ev?.title?.startsWith('Tool call') || TOOL_EVENT_TYPES.has(raw.type));
  const callId = raw.call_id ?? raw.tool_use_id ?? raw.tool_call_id ?? (isTool ? raw.id : null) ?? null;
  const resultBody = isResult ? (raw.output ?? raw.content) : undefined;
  const argBody = raw.arguments ?? raw.input ?? raw.function?.arguments;
  return { callId, isResult, resultBody, argBody };
}

function timelineSection(trace) {
  const events = trace.events ?? [];
  if (!events.length) return '<p class="muted">No events were recorded.</p>';
  const items = events.map((ev) => {
    const raw = parseRaw(ev.raw);
    let body = '';
    const { callId, resultBody, argBody } = timelineEventDetails(ev, raw);
    if (resultBody !== undefined) body = `<h4>Result</h4>${block(resultBody)}`;
    else if (argBody !== undefined) body = `<h4>Arguments</h4>${block(argBody)}`;
    if (callId) body = `<p class="muted">Call ID <code>${escapeHtml(callId)}</code></p>${body}`;
    if (ev.detail) body = `<p>${escapeHtml(ev.detail)}</p>${body}`;
    const injection = Array.isArray(ev.injection) && ev.injection.length
      ? `<div class="warn"><strong>Possible prompt injection.</strong> This result ${ev.injection.map((sign) => `${escapeHtml(sign.label)}${sign.count > 1 ? ` (${escapeHtml(String(sign.count))}×)` : ''}: <code>${escapeHtml(sign.excerpt)}</code>`).join('; ')}</div>` : '';
    body = `${injection}${body}`;
    const flag = injection ? ` ${badge('possible injection', 'failed')}` : '';
    const time = ev.time ?? ev.timestamp;
    return `<li><details${body ? '' : ' class="empty"'}><summary><span class="kind">${escapeHtml(ev.kind)}</span> ${escapeHtml(ev.title)}${ev.status ? ` ${badge(ev.status)}` : ''}${flag}${time ? ` <time>${escapeHtml(time)}</time>` : ''}</summary>${body}</details></li>`;
  });
  return `<ol class="timeline">${items.join('')}</ol>`;
}

function commandText(call) {
  if (Array.isArray(call.argv) && call.argv.length) return call.argv.join(' ');
  return call.proposed ?? call.category_command ?? '';
}

// The dashboard's "agent said vs. sandbox saw" verdict (migration 007):
// 'agrees' and a missing verdict say nothing worth printing.
function reportedDivergence(reportedCheck) {
  if (reportedCheck === 'exit_code_differs') return 'the agent reported a different exit code than the sandbox observed';
  if (reportedCheck === 'duration_differs') return 'the agent reported a different run time than the sandbox observed';
  return null;
}

function commandsSection(calls) {
  const commands = calls.filter((c) => c.kind === 'command' || (Array.isArray(c.argv) && c.argv.length));
  if (!commands.length) return '<p class="muted">No commands were recorded.</p>';
  const rows = commands.map((c) => {
    const exit = c.exit_code == null ? '<span class="muted">—</span>' : badge(String(c.exit_code), c.exit_code === 0 ? 'ok' : 'failed');
    const status = c.status || (c.verified ? 'verified' : 'not observed');
    const error = c.error ? `<div class="error">${escapeHtml(c.error)}</div>` : '';
    const divergence = reportedDivergence(c.reported_check);
    const warn = divergence ? `<div class="error">⚠ ${escapeHtml(divergence)}</div>` : '';
    return `<tr><td><code>${escapeHtml(commandText(c))}</code>${c.description ? `<div class="muted">${escapeHtml(c.description)}</div>` : ''}${error}${warn}</td><td>${exit}</td><td>${badge(status)}</td></tr>`;
  });
  return `<table><thead><tr><th>Command</th><th>Exit code</th><th>What the sandbox saw</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

const CHANGE_WORDS = { A: 'added', D: 'deleted', M: 'modified', T: 'type changed', U: 'unmerged', X: 'unknown', '?': 'changed' };

function filesSection(calls) {
  const files = netFileChanges(calls, { includeUnsnapshotted: false });
  const tooBig = new Set();
  for (const c of calls) {
    for (const path of c.snapshot?.too_big ?? []) tooBig.add(path);
  }
  if (!files.size && !tooBig.size) return '<p class="muted">No file changes were recorded.</p>';
  const rows = [...files.entries()].map(([path, f]) => {
    const lines = [f.added != null ? `<span class="add">+${escapeHtml(String(f.added))}</span>` : '', f.removed != null ? `<span class="del">−${escapeHtml(String(f.removed))}</span>` : ''].filter(Boolean).join(' ');
    const col = lines || (f.steps > 1 ? `<span class="muted">changed in ${escapeHtml(String(f.steps))} steps</span>` : '<span class="muted">—</span>');
    return `<tr><td><code>${escapeHtml(path)}</code></td><td>${escapeHtml(CHANGE_WORDS[f.status] ?? 'changed')}</td><td>${col}</td></tr>`;
  });
  const big = tooBig.size ? `<p class="muted">Too big to diff: ${[...tooBig].map((p) => `<code>${escapeHtml(p)}</code>`).join(', ')}</p>` : '';
  return `${rows.length ? `<table><thead><tr><th>File</th><th>Change</th><th>Lines</th></tr></thead><tbody>${rows.join('')}</tbody></table>` : ''}${big}`;
}

function filePolicySection(calls) {
  const seen = new Set();
  const violations = [];
  for (const c of calls) {
    for (const v of c.file_violations ?? []) {
      if (!v || (v.action !== 'warn' && v.action !== 'deny')) continue;
      const key = `${v.action}\0${v.canonical_path ?? v.path}\0${v.rule ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      violations.push(v);
    }
  }
  if (!violations.length) return '';
  const items = violations.map((v) => {
    const label = v.action === 'deny' ? 'denied by file policy' : 'file policy warning';
    const cls = v.action === 'deny' ? 'failed' : 'neutral';
    const rule = v.rule ? ` <span class="muted">(${escapeHtml(v.rule)})</span>` : '';
    const reason = v.reason ? ` — ${escapeHtml(v.reason)}` : '';
    return `<li><code>${escapeHtml(v.canonical_path ?? v.path)}</code> ${badge(label, cls)}${rule}${reason}</li>`;
  }).join('');
  return `<h2>File policy</h2><ul class="plain">${items}</ul>`;
}

function networkSection(calls, egressPolicy = null, egressError = null) {
  const unreadable = egressError
    ? `<p class="muted">${badge('egress policy unreadable', 'failed')} This run was not judged against any egress policy. <code>${escapeHtml(egressError)}</code></p>`
    : '';
  const destinations = new Set(calls.flatMap((c) => c.network ?? []));
  if (!destinations.size) return `${unreadable}<p class="muted">No network destinations were recorded.</p>`;
  const denied = new Set(egressPolicy?.denied ?? []);
  return `${unreadable}<ul class="plain">${[...destinations].sort().map((d) =>
    `<li><code>${escapeHtml(d)}</code>${denied.has(d) ? ` ${badge('denied', 'failed')}` : ''}</li>`).join('')}</ul>`;
}

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1f2328;--muted:#59636e;--line:#d1d9e0;--card:#f6f8fa;--good:#1a7f37;--bad:#cf222e;--neutral:#6e7781;--add:#1a7f37;--del:#cf222e}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9198a1;--line:#3d444d;--card:#151b23;--good:#3fb950;--bad:#f85149;--neutral:#9198a1;--add:#3fb950;--del:#f85149}}
*{box-sizing:border-box}
body{margin:0 auto;max-width:960px;padding:24px 16px 48px;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
h1{font-size:22px;margin:0 0 4px;word-break:break-all}h2{font-size:17px;margin:32px 0 8px;padding-bottom:4px;border-bottom:1px solid var(--line)}h4{margin:12px 0 4px;font-size:13px}
.muted{color:var(--muted)}
dl.facts{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:8px;margin:16px 0}
dl.facts div{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:8px 10px}
dl.facts dt{font-size:12px;color:var(--muted)}dl.facts dd{margin:0;font-weight:600;word-break:break-word}
pre{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:10px;overflow:auto;max-height:480px;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
code{font:13px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-word}
.badge{display:inline-block;padding:0 8px;border-radius:999px;font-size:12px;border:1px solid currentColor}
.good{color:var(--good)}.bad{color:var(--bad)}.neutral{color:var(--neutral)}
.add{color:var(--add)}.del{color:var(--del)}.error{color:var(--bad);font-size:13px}
.warn{border:1px solid var(--bad);border-radius:6px;padding:8px 10px;margin:8px 0;font-size:14px}
ol.timeline{list-style:none;padding:0;margin:0}
ol.timeline li{border-left:2px solid var(--line);padding:0 0 8px 14px;position:relative}
ol.timeline li::before{content:"";position:absolute;left:-6px;top:8px;width:10px;height:10px;border-radius:50%;background:var(--line)}
summary{cursor:pointer;padding:2px 0}details.empty summary{cursor:default}
.kind{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
time{font-size:12px;color:var(--muted)}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;vertical-align:top;padding:6px 8px;border-bottom:1px solid var(--line)}th{font-size:12px;color:var(--muted);font-weight:600}
ul.plain{padding-left:18px}
footer{margin-top:40px;font-size:12px;color:var(--muted)}
`;

/** The whole report as one HTML string. */
export function formatTraceHtml(trace, { exportedAt = new Date().toISOString() } = {}) {
  const totals = traceTotals(trace);
  const calls = trace.callVerifications ?? [];
  const title = trace.title || trace.promptRaw || trace.id;
  const fact = (label, value) => `<div><dt>${escapeHtml(label)}</dt><dd>${value}</dd></div>`;
  const facts = [
    fact('Status', badge(trace.status ?? 'unknown')),
    fact('Model', escapeHtml(trace.model ?? 'unknown')),
    fact('Provider', escapeHtml(trace.provider ?? 'unknown')),
    fact('Started', escapeHtml(trace.startedAt ?? 'unknown')),
    fact('Duration', escapeHtml(totals.duration)),
    fact('Cost', escapeHtml(totals.cost != null ? `$${totals.cost.toFixed(4)}` : 'unknown')),
    ...(totals.hasTokens ? [fact('Tokens', escapeHtml(`${totals.input} in · ${totals.output} out`))] : []),
    ...(trace.redactions ? [fact('Secrets hidden', escapeHtml(String(trace.redactions)))] : []),
  ].join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>RayTrace · ${escapeHtml(safeSlice(title, 80))}</title>
<style>${STYLE}</style>
</head>
<body>
<header>
<h1>Trace ${escapeHtml(trace.id)}</h1>
<p class="muted">Exported ${escapeHtml(exportedAt)} · format ${VERSION}</p>
<dl class="facts">${facts}</dl>
</header>
<main>
<h2>Prompt</h2>
${block(trace.promptRaw || trace.title || '(no prompt recorded)')}
${trace.answer ? `<h2>Final answer</h2>${block(trace.answer)}` : ''}
${claimWarnings(trace).length ? `<h2>Claims that didn't check out</h2><ul>${claimWarnings(trace).map((warning) => `<li>${escapeHtml(warning.summary)}</li>`).join('')}</ul>` : ''}
<h2>Timeline</h2>
${timelineSection(trace)}
<h2>Commands</h2>
${commandsSection(calls)}
<h2>Files changed</h2>
${filesSection(calls)}
${filePolicySection(calls)}
<h2>Network destinations</h2>
${networkSection(calls, trace.egress_policy, trace.egress_policy_error)}
</main>
<footer>Made with RayTrace. This file works offline and loads nothing from the internet.</footer>
</body>
</html>
`;
}
