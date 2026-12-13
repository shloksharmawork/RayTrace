import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { paths } from './paths.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { formatTraceHtml, timelineEventDetails } from './export-html.mjs';
import { netFileChanges } from './report.mjs';
import { formatTraceOtlp, sendOtlp } from './otlp-export.mjs';
import { claimWarnings } from './claim-warnings.mjs';
import { visibleControls } from './text-safe.mjs';
import { createRedactor, redactionSettings } from '../proxy/redact.mjs';
import { localEgressResolver, localPolicyResolver } from './traces.mjs';

const VERSION = '1.0.0';
export const FORMATS = ['markdown', 'json', 'html', 'otlp'];

// Same wording the HTML export's Files changed table uses.
const CHANGE_WORDS = { A: 'added', D: 'deleted', M: 'modified', T: 'type changed', U: 'unmerged', X: 'unknown', '?': 'changed' };

function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Text as one Markdown code span, shown exactly as recorded. A code span
 * shows `&amp;` literally (entities aren't decoded inside it), so it gets no
 * HTML escaping. Line breaks become spaces, so a multi-line command or error
 * stays inside its list item, and the backtick fence is made longer than any
 * backtick run in the text, so `date` inside a command can't close it. */
function inlineCode(content) {
  const text = String(content ?? '').replace(/\r?\n|\r/g, ' ');
  const longest = Math.max(0, ...(text.match(/`+/g) || []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

function safeCodeBlock(content, lang = '') {
  const text = content !== null && typeof content === 'object' ? JSON.stringify(content, null, 2) : String(content ?? '');
  const matches = text.match(/`+/g) || [];
  let maxBackticks = 3;
  for (const m of matches) {
    if (m.length >= maxBackticks) maxBackticks = m.length + 1;
  }
  const fence = '`'.repeat(maxBackticks);
  return `${fence}${lang}\n${text}\n${fence}`;
}

// The dashboard's "agent said vs. sandbox saw" verdict (migration 007).
// 'agrees' and a missing verdict say nothing worth printing.
function reportedDivergence(reportedCheck) {
  if (reportedCheck === 'exit_code_differs') return 'the agent reported a different exit code than the sandbox observed';
  if (reportedCheck === 'duration_differs') return 'the agent reported a different run time than the sandbox observed';
  return null;
}

export function formatTraceJson(trace) {
  const exported = {
    version: VERSION,
    exported_at: new Date().toISOString(),
    trace: {
      id: trace.id,
      provider: trace.provider,
      model: trace.model,
      status: trace.status ?? 'unknown',
      title: trace.title ?? null,
      prompt: trace.promptRaw ?? null,
      answer: trace.answer ?? null,
      started_at: trace.startedAt ?? null,
      ended_at: trace.endedAt ?? null,
      sandbox_id: trace.sandboxId ?? null,
      fork_id: trace.forkId ?? null,
      // How many secrets masking hid before the trace was stored (#195);
      // the HTML export and the dashboard already show this.
      ...(trace.redactions ? { redactions: trace.redactions } : {}),
      requests: (trace.requests ?? []).map((r) => ({
        id: r.id,
        model: r.model,
        started_at: r.startedAt,
        completed_at: r.completedAt,
        cost: r.cost ?? null,
        input_tokens: r.input_tokens ?? null,
        output_tokens: r.output_tokens ?? null,
      })),
      events: (trace.events ?? []).map((e) => {
        let raw = null;
        if (e.raw) {
          try { raw = typeof e.raw === 'string' ? JSON.parse(e.raw) : e.raw; } catch { raw = e.raw; }
        }
        return {
          kind: e.kind,
          title: e.title,
          ...(e.exchange_id != null ? { exchange_id: e.exchange_id } : {}),
          ...(e.output_index != null ? { output_index: e.output_index } : {}),
          ...(typeof e.detail === 'string' && e.detail.length ? { detail: e.detail } : {}),
          ...(e.status !== undefined ? { status: e.status } : {}),
          timestamp: e.time ?? e.timestamp,
          raw,
          // The injection signs the dashboard and the HTML export already show
          // on this tool result (proxy/injection-check.mjs).
          ...(Array.isArray(e.injection) && e.injection.length ? { injection: e.injection } : {}),
        };
      }),
      evidence: trace.evidence ?? [],
      claim_flags: trace.claimFlags ?? [],
      file_claims: (trace.events ?? []).flatMap((event) => (event.fileClaims ?? []).map((claim) => ({ ...claim, exchange_id: event.exchange_id ?? null, output_index: event.output_index ?? null }))),
      test_claims: (trace.events ?? []).flatMap((event) => (event.testClaims ?? []).map((claim) => ({ ...claim, exchange_id: event.exchange_id ?? null, output_index: event.output_index ?? null }))),
      ...(trace.egress_policy ? { egress_policy: trace.egress_policy } : {}),
      ...(trace.egress_policy_error ? { egress_policy_error: trace.egress_policy_error } : {}),
      call_verifications: trace.callVerifications ?? [],
    },
  };
  return JSON.stringify(exported, null, 2);
}

export function formatTraceMarkdown(trace) {
  const lines = [];
  lines.push(`# Trace ${trace.id}`);
  lines.push('');
  lines.push(`- **Exported:** ${new Date().toISOString()}`);
  lines.push(`- **Format Version:** ${VERSION}`);
  lines.push(`- **Status:** \`${trace.status ?? 'unknown'}\``);
  lines.push(`- **Model:** \`${trace.model ?? 'unknown'}\``);
  lines.push(`- **Provider:** \`${trace.provider ?? 'unknown'}\``);
  lines.push(`- **Started At:** ${trace.startedAt ?? 'unknown'}`);
  lines.push(`- **Ended At:** ${trace.endedAt ?? 'unknown'}`);

  let totalCost = null;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let hasTokenData = false;

  for (const r of trace.requests ?? []) {
    if (r.cost != null) totalCost = (totalCost ?? 0) + r.cost;
    if (r.input_tokens != null) { totalInputTokens += r.input_tokens; hasTokenData = true; }
    if (r.output_tokens != null) { totalOutputTokens += r.output_tokens; hasTokenData = true; }
  }

  lines.push(`- **Cost:** \`${totalCost != null ? `$${totalCost.toFixed(4)}` : 'unknown'}\``);
  if (hasTokenData) {
    lines.push(`- **Tokens:** ${totalInputTokens} input · ${totalOutputTokens} output`);
  }
  if (trace.redactions) {
    lines.push(`- **Secrets hidden:** ${trace.redactions}`);
  }

  lines.push('');
  lines.push('## Prompt');
  lines.push('');
  lines.push(escapeHtml(trace.promptRaw || trace.title || '(no prompt recorded)'));
  lines.push('');

  if (trace.answer) {
    lines.push('## Final Answer');
    lines.push('');
    lines.push(escapeHtml(trace.answer));
    lines.push('');
  }

  const warnings = claimWarnings(trace);
  if (warnings.length) {
    lines.push('## Claims that didn\'t check out', '');
    for (const warning of warnings) lines.push(`- ${escapeHtml(warning.summary).replace(/[\\`*_\[\]]/g, '\\$&')}`);
    lines.push('');
  }
  lines.push('## Timeline & Tool Calls');
  lines.push('');

  if (!trace.events || !trace.events.length) {
    lines.push('*(No events recorded)*');
  } else {
    for (const ev of trace.events) {
      lines.push(`### ${escapeHtml(ev.title)}`);
      lines.push(`- **Kind:** \`${ev.kind}\``);
      if (ev.status) lines.push(`- **Status:** ${inlineCode(ev.status)}`);
      if (ev.detail) lines.push(`- **Detail:** ${inlineCode(ev.detail)}`);
      lines.push(`- **Timestamp:** ${ev.time ?? ev.timestamp ?? 'unknown'}`);

      let rawObj = null;
      if (ev.raw) {
        try { rawObj = typeof ev.raw === 'string' ? JSON.parse(ev.raw) : ev.raw; } catch { rawObj = ev.raw; }
      }

      if (Array.isArray(ev.injection) && ev.injection.length) {
        lines.push(`- **Possible prompt injection:** ${ev.injection.map((sign) => {
          const label = `${escapeHtml(sign.label)}${sign.count > 1 ? ` (${sign.count}×)` : ''}`;
          return `${label}: ${escapeHtml(sign.excerpt).replace(/[\\`*_\[\]]/g, '\\$&')}`;
        }).join('; ')}`);
      }
      const { callId, resultBody, argBody } = timelineEventDetails(ev, rawObj);
      if (callId) {
        lines.push(`- **Call ID:** ${inlineCode(callId)}`);
      }
      if (resultBody !== undefined) {
        lines.push('');
        lines.push('**Output:**');
        lines.push(safeCodeBlock(resultBody));
      } else if (argBody !== undefined) {
        lines.push('');
        lines.push('**Arguments:**');
        lines.push(safeCodeBlock(argBody, 'json'));
      }
      lines.push('');
    }
  }

  if (trace.callVerifications && trace.callVerifications.length) {
    lines.push('## Observed Execution');
    lines.push('');
    for (const v of trace.callVerifications) {
      // The dashboard warns when the agent's own report of the result
      // disagrees with what the sandbox observed (migration 007); keep that
      // warning in the export too, next to the observation it contradicts.
      const divergence = reportedDivergence(v.reported_check);
      lines.push(`- **${escapeHtml(v.name || 'tool')}** (${inlineCode(v.call_id)}): ` +
        `status=\`${v.status || (v.verified ? 'verified' : 'unverified')}\`` +
        `${v.proposed ? ` · proposed: ${inlineCode(v.proposed)}` : ''}` +
        `${v.error ? ` · error: ${inlineCode(v.error)}` : ''}` +
        `${divergence ? ` · **${divergence}**` : ''}`);
    }
    lines.push('');
  }

  // The evidence the HTML export lists in its Files changed and Network
  // destinations sections: a Markdown export must not lose it.
  const calls = trace.callVerifications ?? [];
  const changedFiles = netFileChanges(calls, { includeUnsnapshotted: false });
  const tooBig = new Set();
  for (const call of calls) {
    for (const path of call.snapshot?.too_big ?? []) tooBig.add(path);
  }
  if (changedFiles.size || tooBig.size) {
    lines.push('## Files changed');
    lines.push('');
    for (const [path, file] of changedFiles) {
      const delta = [file.added != null ? `+${file.added}` : '', file.removed != null ? `−${file.removed}` : ''].filter(Boolean).join(' ');
      const detail = delta || (file.steps > 1 ? `changed in ${file.steps} steps` : '');
      lines.push(`- ${inlineCode(path)} — ${CHANGE_WORDS[file.status] ?? 'changed'}${detail ? ` · ${detail}` : ''}`);
    }
    if (tooBig.size) lines.push(`- Too big to diff: ${[...tooBig].map(inlineCode).join(', ')}`);
    lines.push('');
  }
  const seenFileViolations = new Set();
  const fileViolations = [];
  for (const call of calls) {
    for (const violation of call.file_violations ?? []) {
      if (!violation || (violation.action !== 'warn' && violation.action !== 'deny')) continue;
      const key = `${violation.action}\0${violation.canonical_path ?? violation.path}\0${violation.rule ?? ''}`;
      if (seenFileViolations.has(key)) continue;
      seenFileViolations.add(key);
      fileViolations.push(violation);
    }
  }
  if (fileViolations.length) {
    lines.push('## File policy', '');
    for (const v of fileViolations) {
      const tag = v.action === 'deny' ? 'denied by file policy' : 'file policy warning';
      lines.push(`- ${inlineCode(v.canonical_path ?? v.path)} — **${tag}**${v.rule ? ` (${inlineCode(v.rule)})` : ''}${v.reason ? ` · ${escapeHtml(v.reason)}` : ''}`);
    }
    lines.push('');
  }
  const destinations = [...new Set((trace.callVerifications ?? []).flatMap((call) => call.network ?? []))].sort();
  const deniedDestinations = new Set(trace.egress_policy?.denied ?? []);
  if (destinations.length || trace.egress_policy_error) {
    lines.push('## Network destinations');
    lines.push('');
    if (trace.egress_policy_error) {
      lines.push(`- **egress policy unreadable** — This run was not judged against any egress policy. ${inlineCode(trace.egress_policy_error)}`);
    }
    for (const destination of destinations) {
      lines.push(`- ${inlineCode(destination)}${deniedDestinations.has(destination) ? ' — **denied by egress policy**' : ''}`);
    }
    lines.push('');
  }

  // Markdown is read in a terminal as often as in an editor: recorded text
  // must not be able to drive it. JSON already escapes these characters.
  return visibleControls(lines.join('\n'));
}

/** One short hint line listing the export formats other than `format`. */
export function formatHint(format = 'markdown') {
  const cleanFormat = format?.toLowerCase() ?? 'markdown';
  const others = FORMATS.filter((f) => f !== cleanFormat);
  return `Other formats: --format ${others.join('|')}`;
}

export async function exportCommand(traceId, { format = 'markdown', output = null } = {}, deps = {}) {
  if (!traceId || !traceId.trim()) {
    throw new Error('Trace ID is required. Usage: raytrace export <trace-id> [--format json|markdown|html|otlp] [--output <file>]');
  }
  const cleanId = traceId.trim();
  const cleanFormat = format?.toLowerCase() ?? 'markdown';
  if (!FORMATS.includes(cleanFormat)) {
    throw new Error(`Invalid format: ${format}. Expected 'markdown', 'json', 'html' or 'otlp'.`);
  }
  if (output !== null && output !== undefined && !String(output).trim()) {
    throw new Error('Invalid --output path: value must not be empty.');
  }

  const dbPath = paths.database;
  if (!existsSync(dbPath)) {
    throw new Error(`No evidence database found at ${dbPath}. Has raytrace been started?`);
  }

  const redaction = redactionSettings(process.env);
  for (const warning of redaction.warnings) console.error(`[raytace] ${warning}`);
  const redactor = createRedactor(redaction.options);

  const store = openEvidenceStore(dbPath, { readOnly: true });
  let trace;
  try {
    const traces = await readTraces(store, {
      turnId: cleanId,
      includeHistory: true,
      evidence: true,
      includeActivity: cleanFormat === 'otlp',
      // File-policy and egress-policy verdicts as the dashboard gives them, from any folder.
      policyForSandbox: localPolicyResolver(),
      egressForSandbox: localEgressResolver(),
      // Mask complete arguments and answers before their previews are shortened.
      redactPreview: (value) => redactor.redactValue(value).value,
    });
    trace = traces.find((t) => t.id === cleanId) || traces[0];
  } finally {
    store.close();
  }

  if (!trace) {
    throw new Error(`Trace not found: ${cleanId}`);
  }

  // Also mask the rest of the trace, including legacy raw evidence.
  trace = redactor.redactValue(trace).value;

  const content = cleanFormat === 'json' ? formatTraceJson(trace)
    // Printed to a terminal when there is no --output, like markdown.
    : cleanFormat === 'html' ? visibleControls(formatTraceHtml(trace))
      : cleanFormat === 'otlp' ? formatTraceOtlp(trace)
      : formatTraceMarkdown(trace);

  const stdout = deps.stdout ?? process.stdout;
  const printHint = deps.hint ?? (deps.stderr ? (line) => deps.stderr.write(`${line}\n`) : console.error);
  const log = deps.log ?? console.log;

  // The live export is opt-in through the environment, and awaited: a receiver
  // that refuses the export fails the command rather than reporting success.
  const otlpEndpoint = process.env.RAYTRACE_OTLP_ENDPOINT;
  const deliver = async () => {
    if (cleanFormat !== 'otlp' || !otlpEndpoint) return false;
    await sendOtlp(content, otlpEndpoint);
    return true;
  };

  if (output) {
    const outPath = resolve(output);
    try {
      writeFileSync(outPath, content, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new Error(`File already exists: ${outPath}. Refusing to overwrite.`);
      }
      throw error;
    }
    if (await deliver()) printHint(`Sent to OTLP endpoint. ${formatHint(cleanFormat)}`);
    else printHint(formatHint(cleanFormat));
    return content;
  }

  // stdout stays the export itself, so a pipeline still gets clean JSON; where
  // the export went is a note for the person, on stderr.
  if (await deliver()) printHint('Sent to OTLP endpoint.');
  log(content);
  if (stdout?.isTTY) printHint(formatHint(cleanFormat));
  return content;
}
