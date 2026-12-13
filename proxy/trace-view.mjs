/**
 * The dashboard's trace view: captured exchanges grouped into turns, each
 * with its steps, its evidence, and what the sandbox observed for every tool
 * call. Shared by the local proxy (raytace-proxy.mjs, its SQLite store) and
 * the hosted evidence service (RayTrace's cloud, a Postgres
 * store bound to one org); `db` is either, every call into it awaited.
 */
import { callItemMeta, evidenceFor, outcome, proposedCommand } from './experiment-engine.mjs';
import { callKind } from './tool-metadata.mjs';
import { callCategory } from './call-category.mjs';
import { latestSessionRows, promptAsWritten } from './prompt-traces.mjs';
import { omitToolChunkIds, reportedSuccess, toolResultStatus, TOOL_RESULT_KINDS } from './tool-metadata.mjs';
import { requestMetrics } from './request-metrics.mjs';
import { describeCommand } from './exec-narrative.mjs';
import { detectBuildInstallClaims } from './build-install-claims.mjs';
import { injectionSignals, toolResultText } from './injection-check.mjs';
import { checkFileClaims } from './file-claims.mjs';
import { evaluateCallFileViolations, loadFilePolicy } from '../src/file-policy.mjs';
import { evaluateCallEgressViolations, loadEgressPolicy, refusedByPolicy } from '../src/egress-policy.mjs';
import { checkTestClaims } from './test-claims.mjs';
import { normalizeGeminiExchange } from './gemini-adapter.mjs';
import { normalizeOpenCodeExchange } from './opencode-adapter.mjs';

function shortened(value, limit = 104) { const text = typeof value === 'string' ? value : JSON.stringify(value ?? ''); return text.length > limit ? `${text.slice(0, limit - 1)}…` : text; }
function toolKind(name) { const lower = name.toLowerCase(); return /search|rg|grep/.test(lower) ? 'search' : /read|open|cat|list/.test(lower) ? 'read' : /write|edit|patch|apply/.test(lower) ? 'edit' : 'test'; }
function event(kind, title, detail, time, raw) { return { kind, title, detail, time, raw: JSON.stringify(raw, null, 2) }; }
function publicOutput(item) {
  // Reasoning items can contain opaque/private model state. Keep only the
  // configuration and any explicit summary; never present hidden content as a trace.
  if (item?.type === 'reasoning') return { type: 'reasoning', id: item.id, summary: item.summary ?? null, encrypted_content: item.encrypted_content ? '[present]' : undefined };
  return item;
}
function extractText(item) {
  const content = item?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => part?.text || part?.content || '').filter(Boolean).join(' ');
  return item?.text || '';
}
export function executionFields(real) {
  return {
    exec_id: real?.exec_id ?? null,
    pid: real?.pid ?? null,
    start_time_ns: real?.start_time_ns ?? null,
    argv: Array.isArray(real?.argv) ? real.argv : null,
    started_at: real?.started_at ?? null,
    ended_at: real?.ended_at ?? null,
    exit_code: real?.exit_code ?? null,
    window_start_ms: real?.window_start_ms ?? null,
    window_end_ms: real?.window_end_ms ?? null,
  };
}
/** File tools that write from the agent's own process, so they have no exec and
 * never get a runtime target. Their call carries the path instead. */
const NATIVE_WRITE_TOOLS = /^(?:Edit|Write|MultiEdit|NotebookEdit|str_replace_editor|apply_patch|create_file|edit_file|write_file)$/i;

/**
 * Categories in which a named file tool changed a file. `write` and `edit` do;
 * `read`/`search` do not, and neither does an unplaced call.
 */
const WRITE_CATEGORIES = new Set(['write', 'edit']);

/**
 * The path a native file-write tool call wrote, or null.
 *
 * Only a call the trace already treats as successful counts: a failed `Write`
 * is not evidence the file changed. The path comes from the call's own
 * arguments, the only record a process-less write leaves behind.
 *
 * The tool name alone is not enough, because one name covers several
 * operations: `str_replace_editor` also has a `view` command that only reads,
 * and `call-category.mjs` already places that call as `read`. Corroborating on
 * the name would let a successful `view` of `src/app.js` clear a claim the
 * snapshots contradict, which hides a false claim — the opposite failure from
 * the one this evidence was added for (#553 review). Without a category the
 * call is not counted either: an unknown operation is not a known write.
 */
export function nativeWritePath(call) {
  if (!call || call.succeeded !== true) return null;
  if (!WRITE_CATEGORIES.has(call.category)) return null;
  if (!NATIVE_WRITE_TOOLS.test(String(call.name ?? ''))) return null;
  let args = call.args;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return null; } }
  if (!args || typeof args !== 'object') return null;
  const path = args.file_path ?? args.path ?? args.notebook_path ?? args.filePath ?? null;
  return typeof path === 'string' && path.trim() ? path.trim() : null;
}

export function splitExchange(row, replayReason = () => undefined, redactPreview = (value) => value) {
  const request = row.request?.payload || {}; const response = row.response?.payload || {};
  // Preserve the date and UTC offset so each viewer can render their local time.
  const started = new Date(row.timestamp).toISOString(); const completed = new Date(row.completed_at || row.timestamp).toISOString();
  const input = Array.isArray(request.input) ? request.input : Array.isArray(request.messages) ? request.messages : [];
  const output = Array.isArray(response.output) ? response.output : Array.isArray(response.content) ? response.content : [];
  const toolCount = (request.tools || []).length + input.flatMap((item) => item?.tools || []).length;
  // undefined: no replay snapshot held for it; null: replayable.
  const held = replayReason(row.span_id);
  const reason = held === undefined ? 'Capture a fresh request after starting this proxy. Replay snapshots expire after 30 minutes or a restart.' : held;
  let decision = null; try { decision = outcome(response); } catch { /* incomplete capture */ }
  const steps = [event('model', 'Context assembled', `${request.model || 'unknown model'} · ${input.length} input items · ${toolCount} available tools`, started, { exchange_id: row.span_id, model: request.model, stream: request.stream, input_items: input.length, tool_count: toolCount, reasoning: request.reasoning ?? null, replay_reason: reason, decision })];
  for (const item of input) {
    const isChatResult = item?.role === 'tool' && typeof item?.tool_call_id === 'string' && item.tool_call_id;
    const blocks = TOOL_RESULT_KINDS.includes(item?.type)
      ? [item]
      : isChatResult
        ? [{ ...item, type: 'tool_result', call_id: item.tool_call_id }]
        : (item?.role === 'user' && Array.isArray(item.content))
          ? item.content.filter((part) => TOOL_RESULT_KINDS.includes(part?.type))
          : [];
    for (const resultItem of blocks) {
      const name = resultItem.name || resultItem.tool_name || resultItem.call_id || resultItem.tool_use_id || resultItem.tool_call_id || 'tool';
      const callId = resultItem.call_id || resultItem.tool_use_id || resultItem.tool_call_id;
      const normalized = resultItem.call_id || !callId ? resultItem : { ...resultItem, call_id: callId };
      steps.push(event(toolKind(name), `Tool result: ${name}`, toolResultStatus(normalized), started, normalized));
    }
  }
  for (const [outputIndex, item] of output.entries()) {
    if (item?.type === 'reasoning') {
      const effort = response.reasoning?.effort || request.reasoning?.effort || 'model default';
      steps.push(event('model', 'Reasoning phase', `Effort: ${effort}. Private reasoning content is intentionally not displayed.`, completed, publicOutput(item)));
      continue;
    }
    const { name, args: itemArgs } = callItemMeta(item);
    if (name && /function_call|tool_use|tool_call/i.test(item?.type || '')) {
      const data = itemArgs ?? '';
      steps.push({ ...event(toolKind(name), `Tool call: ${name}`, shortened(redactPreview(data)), completed, publicOutput(item)), exchange_id: row.span_id, output_index: outputIndex });
      continue;
    }
    if (/message|text/i.test(item?.type || '')) steps.push({ ...event('model', 'Model answer', shortened(redactPreview(extractText(item)), 180) || 'Message completed', completed, publicOutput(item)), exchange_id: row.span_id, output_index: outputIndex });
  }
  steps.push(event('model', `${row.cancelled ? 'Exchange cancelled' : 'Exchange complete'} · ${row.response?.status || 'unknown'}`, `${row.request?.bytes || 0} B sent · ${row.response?.bytes || 0} B received`, completed, { response_status: row.cancelled ? 'cancelled' : response.status ?? null, http_status: row.response?.status ?? null, request_bytes: row.request?.bytes || 0, response_bytes: row.response?.bytes || 0, response_reasoning: response.reasoning ?? null }));
  return steps;
}
export async function readTraces(db, {
  includeHistory = false,
  limit = undefined,
  evidence = true,
  replayReason = () => undefined,
  turnId = null,
  includeActivity = false,
  redactPreview,
  filePolicy = undefined,
  egressPolicy = undefined,
  workspaceRoot = undefined,
  homeDir = undefined,
  projectRoot = undefined,
  policyForSandbox = null,
  /** (sandboxId) -> the egress policy its project defines, or null. */
  egressForSandbox = null,
} = {}) {
  let rows = (turnId && db?.turnExchanges ? await db.turnExchanges(turnId) : await db.exchangeRows({ history: includeHistory }))
    .map(omitToolChunkIds)
    .map(normalizeGeminiExchange)
    .map(normalizeOpenCodeExchange);
  const truncated=Boolean(turnId && rows.length>2000);
  if(turnId) rows=rows.slice(0,2000);
  // Rows arrive already grouped: each carries its turn as trace_id and the
  // turn's prompt as promptTitle, decided once at capture (evidence-store.mjs).
  const groupedRows = rows;
  // The store already scopes the live view to the newest session; keep the
  // filter so captures made before session tracking behave as they always did.
  const exchangeRows = (turnId || includeHistory) ? groupedRows : (latestSessionRows(groupedRows).length ? latestSessionRows(groupedRows) : groupedRows);
  // A tool call proposed in one captured exchange comes back as evidence (its
  // result) in a later one. Index call_id -> the exchange that first proposed it
  // so the UI can jump from "this evidence" to "the decision that produced it".
  const origins = [];
  const originByCall = new Map();
  for (const row of exchangeRows) {
    const payload = row.response?.payload;
    const output = Array.isArray(payload?.output) ? payload.output : Array.isArray(payload?.content) ? payload.content : [];
    for (const [outputIndex, item] of output.entries()) {
      const { callId, name, args: itemArgs } = callItemMeta(item);
      if (callId && /function_call|tool_use|tool_call/i.test(item?.type || '')) {
        const scopedKey = `${row.session_id || ''}:${callId}`;
        {
          const args = itemArgs ?? '';
          const info = {
            call_id: callId,
            trace_id: row.trace_id,
            session_id: row.session_id,
            exchange_id: row.span_id,
            output_index: outputIndex,
            name: name ?? undefined,
            kind: callKind(name ?? undefined),
            // What the call did, for the Tool column; null with its command
            // when only Jev can say (call-category.mjs resolveCategories).
            category: callCategory(name ?? undefined, args),
            proposed: proposedCommand(args, name ?? undefined),
            args,
          };
          origins.push(info);
          // Reused IDs inside one session cannot identify a result reliably.
          originByCall.set(scopedKey,originByCall.has(scopedKey)?null:info);
        }
      }
    }
  }
  const grouped = new Map();
  const shownResultsByTrace = new Map(); // trace_id -> Set(call_id) already rendered once
  for (const row of exchangeRows) {
    const trace = grouped.get(row.trace_id) || { id: row.trace_id, provider: row.provider, agent: row.agent ?? null, model: row.request?.payload?.model || 'unknown model', title: promptAsWritten(row.promptTitle), promptRaw: row.promptTitle, startedAt: row.timestamp, status: row.turn_status || 'complete', events: [], evidence: [], requests: [], ...(turnId ? {comparisonRequests:[],captureComplete:!truncated} : {}) };
    if (row.turn_status) trace.status = row.turn_status;
    const shownResults = shownResultsByTrace.get(row.trace_id) || new Set();
    // rtp- a project's sandbox; rtf- a Playground fork of one (playground.mjs).
    if (/^rt[pf]-[a-f0-9]{32}$/.test(row.session_id || '')) trace.sandboxId = row.session_id;
    if (/^rtf-[a-f0-9]{32}$/.test(row.session_id || '')) trace.forkId = row.session_id;
    shownResultsByTrace.set(row.trace_id, shownResults);
    if(turnId) {
      const payload=row.request?.payload ?? {};
      trace.comparisonRequests.push({exchangeId:row.span_id,model:payload.model??null,
        settings:Object.fromEntries(Object.entries(payload).filter(([key])=>!['input','messages','instructions','system','tools','stream','store','metadata','previous_response_id','conversation','client_request_id'].includes(key))),
        instructions:payload.instructions??payload.system??null,tools:payload.tools??[],
        context:evidenceFor(payload,row.span_id).filter(item=>item.kind!=='tool result')});
    }
    if (row.redactions?.count) trace.redactions = (trace.redactions ?? 0) + row.redactions.count;
    const metrics = row.metrics || requestMetrics(row);
    const elapsedMs = row.completed_at ? Date.parse(row.completed_at) - Date.parse(row.timestamp) : NaN;
    const inputTokens = metrics.input_tokens ?? metrics.input ?? null;
    const outputTokens = metrics.output_tokens ?? metrics.output ?? null;
    const durationMs = metrics.durationMs ?? (Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : null);
    const responseModel = row.response?.payload?.model;
    trace.requests.push({ id: row.span_id, model: row.request?.payload?.model || 'unknown', startedAt: row.timestamp, completedAt: row.completed_at || null,
      ...metrics, input: metrics.input ?? inputTokens, output: metrics.output ?? outputTokens, durationMs,
      ...(typeof responseModel === 'string' && responseModel.trim() ? { response_model: responseModel } : {}),
      input_tokens: inputTokens, output_tokens: outputTokens });
    // Rows are oldest-first, so the last request that produced text is the
    // turn's final answer, and the last completion is when the turn ended.
    trace.endedAt = row.completed_at || row.timestamp;
    try { const text = outcome(row.response?.payload || {}).text; if (text) trace.answer = text; } catch { /* incomplete capture */ }
    trace.events.push(...splitExchange(row, replayReason, redactPreview).map((step) => {
      if (!step.title.startsWith('Tool result:')) return step;
      const raw = JSON.parse(step.raw); const callId = raw.call_id || raw.tool_use_id || raw.tool_call_id;
      const origin = callId ? originByCall.get(`${row.session_id || ''}:${callId}`) : null;
      // The tool result carries only a call_id and output, never the tool's
      // name — fall back to the exchange that originally proposed the call,
      // where the real name is known, instead of showing the raw id.
      const label = origin?.name ? `Tool result: ${origin.name}` : step.title;
      // The icon was classified from the same fallback name (usually the raw
      // call_id, which never matches any category) — reclassify once the real
      // tool name is known so the icon matches what the tool actually did.
      const kind = origin?.name ? toolKind(origin.name) : step.kind;
      // Clicking a result investigates the earlier decision to call that tool,
      // using its pre-action context rather than its newly returned contents.
      return { ...step, title: label, kind, ...(origin ? { exchange_id: origin.exchange_id, output_index: origin.output_index } : {}) };
    }).filter((step) => {
      if (!step.title.startsWith('Tool result:')) return true;
      // Full conversation history is resent on every turn, so the same result
      // would otherwise appear again in every later request's input — once is
      // enough; the repeats carry no new information.
      const raw = JSON.parse(step.raw);
      const callId = raw.call_id || raw.tool_use_id || raw.tool_call_id;
      if (!callId || !shownResults.has(callId)) { if (callId) shownResults.add(callId); return true; }
      return false;
    }));
    for (const item of evidence ? evidenceFor(row.request?.payload, row.span_id) : []) {
      const origin = item.call_id ? originByCall.get(`${row.session_id || ''}:${item.call_id}`) : null;
      trace.evidence.push({ ...item, origin: origin && origin.exchange_id !== row.span_id ? origin : null });
    }
    grouped.set(row.trace_id, trace);
  }
  // Overlay observed sandbox execution (runtime_processes + attributions,
  // via db.divergence) onto each tool-result evidence item, keyed by call_id —
  // the one field both sides share. Falls back to evidenceFor's regex
  // heuristic (succeeded, based on scanning the result text) wherever no
  // process was tied to the call, e.g. a session run outside the sandbox.
  const egressResolved = new Map(); // trace -> policy, for the run summary below
  // A malformed .raytrace/egress.yaml used to become "no policy" with nothing said.
  const egressErrors = new Map();
  for (const trace of grouped.values()) {
    const shownResults = shownResultsByTrace.get(trace.id) || new Set();
    const traceOrigins = [...origins.values()].filter((origin) => origin.trace_id === trace.id);
    for (const origin of traceOrigins) {
      if (!shownResults.has(origin.call_id) && originByCall.get(`${origin.session_id || ''}:${origin.call_id}`)===origin) {
        const reported = db?.toolCallResult ? await db.toolCallResult(origin.call_id, { exchangeId: origin.exchange_id, sessionId: origin.session_id || trace.sandboxId }) : null;
        if (reported) {
          const rawItem = (reported && typeof reported === 'object')
            ? { ...reported, call_id: origin.call_id }
            : { call_id: origin.call_id, output: reported };
          trace.events.push({
            ...event(toolKind(origin.name), `Tool result: ${origin.name}`,
              toolResultStatus(rawItem), trace.endedAt, rawItem),
            exchange_id: origin.exchange_id,
            output_index: origin.output_index
          });
          shownResults.add(origin.call_id);
        }
      }
    }
    const spanIds = trace.requests.map((request) => request.id);
    const divergenceRows = (await db.divergence(spanIds)).filter((row) => row.call_id);
    const callKey = (exchangeId, callId, outputIndex) => JSON.stringify([exchangeId, callId, outputIndex]);
    const byCall = new Map(divergenceRows.map((row) => [callKey(row.span_id, row.call_id, row.output_index), row]));
    const isUnique = (origin) => originByCall.get(`${origin.session_id || ''}:${origin.call_id}`) === origin;
    const realFor = (origin) => origin ? byCall.get(callKey(origin.exchange_id, origin.call_id, origin.output_index)) : null;
    // Processes that ran underneath each call. divergence() joins on call_id
    // and a descendant's is null by definition, so these need their own query
    // (inherited attributions; see db.descendants in evidence-store.mjs).
    const descendantsByCall = new Map();
    for (const row of await db.descendants(spanIds)) {
      if (!descendantsByCall.has(row.parent_call_id)) descendantsByCall.set(row.parent_call_id, []);
      descendantsByCall.get(row.parent_call_id).push({
        id: row.id, tier: row.tier, pid: row.pid, ppid: row.ppid, start_time_ns: row.start_time_ns ?? null, argv: row.argv,
        status: row.status ?? null, error: row.error ?? null,
        started_at: row.started_at ?? null, ended_at: row.ended_at ?? null,
      });
    }
    // Where a sandboxed Claude Code's project folder stood after each call,
    // and any host-observed activity facts (file, network, dns) stamped with call_id.
    const allCallIds = traceOrigins.map((origin) => origin.call_id);
    const sessionScope = { sessionId: trace.sandboxId || trace.id };
    const snapshots = await db.snapshotsForCalls(allCallIds, sessionScope);
    const activityFacts = db?.activityFactsForCalls ? await db.activityFactsForCalls(allCallIds, sessionScope) : new Map();
    const fileTargets = db?.fileTargetsForCalls ? await db.fileTargetsForCalls(allCallIds, sessionScope) : new Map();
    const toolContexts = db?.toolCallContexts ? await db.toolCallContexts(allCallIds) : new Map();
    let activeFilePolicy = filePolicy;
    let activeWorkspaceRoot = workspaceRoot;
    let activeHomeDir = homeDir;
    if (activeFilePolicy === undefined && policyForSandbox) {
      const resolved = await policyForSandbox(trace.sandboxId ?? null);
      if (resolved && typeof resolved === 'object' && 'policy' in resolved) {
        activeFilePolicy = resolved.policy;
        if (resolved.workspaceRoot !== undefined) activeWorkspaceRoot = resolved.workspaceRoot;
        if (resolved.homeDir !== undefined) activeHomeDir = resolved.homeDir;
      } else {
        activeFilePolicy = resolved ?? null;
      }
    }
    if (activeFilePolicy === undefined) {
      try { activeFilePolicy = loadFilePolicy({ projectRoot: projectRoot ?? process.cwd() }); }
      catch { activeFilePolicy = null; }
    }
    let activeEgressPolicy = egressPolicy;
    if (activeEgressPolicy === undefined && egressForSandbox) {
      // A resolver that answers nothing (a trace with no local sandbox) is no
      // policy, not a failed read: it may answer null, or not a promise at all.
      // A resolver that answers `{ error }` did find a policy and could not read
      // it, which is the case worth reporting.
      try {
        activeEgressPolicy = (await egressForSandbox(trace.sandboxId ?? null)) ?? null;
        if (activeEgressPolicy?.error) { egressErrors.set(trace, activeEgressPolicy.error); activeEgressPolicy = null; }
      } catch (err) { activeEgressPolicy = null; egressErrors.set(trace, err?.message ?? String(err)); }
    }
    if (activeEgressPolicy === undefined) {
      try { activeEgressPolicy = loadEgressPolicy({ projectRoot: projectRoot ?? process.cwd() }); }
      catch (err) { activeEgressPolicy = null; egressErrors.set(trace, err?.message ?? String(err)); }
    }
    egressResolved.set(trace, activeEgressPolicy);
    const isSandboxTrace = /^rt[pf]-[a-f0-9]{32}$/.test(trace.sandboxId || '');
    const policyWorkspaceRoot = activeWorkspaceRoot ?? (isSandboxTrace ? '/workspace' : (projectRoot ?? process.cwd()));
    const policyHomeDir = activeHomeDir ?? (isSandboxTrace ? '/home/node' : undefined);
    const FILE_WRITERS = /^(?:Write|Edit|MultiEdit|NotebookEdit|apply_patch)$/i;
    const factVerification = (origin, real) => {
      if (real && real.outcome !== 'not_executed') {
        return {
          outcome: real.outcome,
          verified: true,
          status: real.status ?? null,
          error: real.error ?? null,
          match_score: real.match_score ?? null,
          match_basis: real.match_basis ?? null,
          source: real.source ?? null,
          kernel_confirmed: real.kernel_confirmed === 1,
          file_confirmed: false,
          tier: real.tier ?? null,
        };
      }
      const facts = isUnique(origin) ? activityFacts.get(origin.call_id) ?? [] : [];
      const fileFacts = facts.filter((fact) => fact.kind === 'file');
      const snapshot = isUnique(origin) ? snapshots.get(origin.call_id) ?? null : null;
      if (origin.kind === 'file') {
        if (fileFacts.length > 0) {
          const fromReport = fileFacts.some((fact) => fact.call_from === 'tool_report');
          return {
            outcome: 'file_observed',
            verified: true,
            status: 'completed',
            error: null,
            match_score: 1,
            match_basis: fromReport ? 'tool_report' : 'file_fact',
            source: 'file_fact',
            kernel_confirmed: false,
            file_confirmed: true,
            tier: 'corroborated',
          };
        }
        if (snapshot?.changed === true) {
          return {
            outcome: 'file_observed',
            verified: true,
            status: 'completed',
            error: null,
            match_score: 1,
            match_basis: 'snapshot',
            source: 'snapshot',
            kernel_confirmed: false,
            file_confirmed: true,
            tier: 'corroborated',
          };
        }
        if (!FILE_WRITERS.test(origin.name || '')) {
          // Read-only file tools (Read, Grep, Glob, LS) run inside the agent
          // process and start no program; never flag them as a missing command.
          return {
            outcome: 'in_agent',
            verified: false,
            status: 'in_agent',
            error: null,
            match_score: null,
            match_basis: null,
            source: null,
            kernel_confirmed: false,
            file_confirmed: false,
            tier: null,
          };
        }
      } else if (facts.length > 0) {
        // Activity already carries this call_id (e.g. network/dns/file fact),
        // so the call definitely ran even if the process row has not joined yet.
        return {
          outcome: 'join_pending',
          verified: true,
          status: 'join_pending',
          error: null,
          match_score: 1,
          match_basis: 'id',
          source: 'activity_fact',
          kernel_confirmed: false,
          file_confirmed: fileFacts.length > 0,
          tier: 'corroborated',
        };
      }
      return {
        outcome: real?.outcome ?? 'not_executed',
        verified: false,
        status: real?.status ?? null,
        error: real?.error ?? null,
        match_score: real?.match_score ?? null,
        match_basis: real?.match_basis ?? null,
        source: real?.source ?? null,
        kernel_confirmed: false,
        file_confirmed: false,
        tier: real?.tier ?? null,
      };
    };

    const originByCallId = new Map(traceOrigins.filter(isUnique).map((origin) => [origin.call_id, origin]));
    trace.evidence = trace.evidence.map((item) => {
      const origin = item.call_id ? originByCallId.get(item.call_id) : null;
      const real = realFor(origin);
      if (!real && !origin) return item;
      const resolved = origin ? factVerification(origin, real) : {
        outcome: real.outcome,
        verified: real.outcome !== 'not_executed',
        status: real.status ?? null,
        error: real.error ?? null,
        match_score: real.match_score ?? null,
        match_basis: real.match_basis ?? null,
        source: real.source ?? null,
        kernel_confirmed: real.kernel_confirmed === 1,
        file_confirmed: false,
        tier: real.tier ?? null,
      };
      return {
        ...item,
        real_outcome: resolved.outcome,
        real_status: resolved.status,
        real_error: resolved.error,
        match_score: resolved.match_score,
        match_basis: resolved.match_basis,
        // Which witness observed it (gvisor, file_fact, snapshot, activity_fact),
        // and whether the runtime layer saw a program start.
        source: resolved.source,
        kernel_confirmed: resolved.kernel_confirmed,
        file_confirmed: resolved.file_confirmed,
        tier: resolved.tier,
        // The call's own process, so the decision chain can say which pid
        // this call ran as and jump to it in the sandbox tree.
        ...executionFields(real),
        descendants: origin && isUnique(origin) ? descendantsByCall.get(item.call_id) ?? [] : [],
        descendant_count: real?.descendant_count ?? 0,
        verified: resolved.verified,
        // Whether the agent's own report of the result (exit code, wall
        // time) agrees with what the runtime observed. See migration 007.
        reported_check: real?.reported_check ?? null,
        // Real ground truth overrides the text-scanning heuristic once we
        // have it -- except while a sandbox command is still 'running' /
        // 'join_pending' / 'in_agent' or its outcome is 'unknown'.
        succeeded: resolved.verified && resolved.kernel_confirmed && resolved.status !== 'running' && resolved.status !== 'unknown'
          ? resolved.status === 'completed' : item.succeeded,
      };
    });

    // Flat, per-call verification list for the graph view: unlike `evidence`
    // above, this isn't limited to calls whose result got resent as later
    // input — it covers every call this trace ever proposed, including one
    // in the very last response with no later request to resend it into.
    // Real ground truth wins once the runtime saw the program start; the
    // reported result stands in until then. Kept out of the per-call object
    // build so a call nothing asks about costs nothing.
    const succeededForCall = (resolved, result) => (resolved.verified && resolved.kernel_confirmed
      && resolved.status !== 'running' && resolved.status !== 'unknown'
      ? resolved.status === 'completed' : reportedSuccess(result));
    trace.callVerifications = traceOrigins.map((origin) => {
      const real = realFor(origin);
      const resolved = factVerification(origin, real);
      const callDescendants = isUnique(origin) ? descendantsByCall.get(origin.call_id) ?? [] : [];
      const callSnapshot = isUnique(origin) ? snapshots.get(origin.call_id) ?? null : null;
      const callContext = isUnique(origin) ? toolContexts.get(origin.call_id) : null;
      const callArgs = origin.args ?? callContext?.args ?? null;
      const commandText = origin.kind === 'command'
        ? (Array.isArray(real?.argv) && real.argv.length ? real.argv.join(' ') : origin.proposed)
        : null;
      const fileViolations = evaluateCallFileViolations({
        command: commandText,
        descendants: callDescendants,
        toolName: origin.name,
        args: callArgs,
        fileTargets: isUnique(origin) ? fileTargets.get(origin.call_id) ?? [] : [],
        activityFacts: isUnique(origin) ? activityFacts.get(origin.call_id) ?? [] : [],
        snapshot: callSnapshot,
        filePolicy: activeFilePolicy,
        workspaceRoot: policyWorkspaceRoot,
        homeDir: policyHomeDir,
        // A sandbox's paths name its own filesystem, never this machine's:
        // resolving them here follows the host's symlinks (on macOS `/home`
        // is a firmlink and `/tmp`, `/etc`, `/var` lead to `/private/...`),
        // so every guest path is canonicalized lexically.
        virtualRoots: isSandboxTrace ? ['/'] : undefined,
      });
      // Destinations this call connected to; lookups and local listen sockets
      // stay in the call's activity, since neither is outbound egress.
      const callFacts = isUnique(origin) ? activityFacts.get(origin.call_id) ?? [] : [];
      const callNetwork = [...new Set(callFacts
        .filter((fact) => fact.kind === 'network' && fact.effect !== 'listen' && fact.subject)
        .map((fact) => String(fact.subject)))];
      const egressViolations = evaluateCallEgressViolations({
        network: callNetwork,
        activityFacts: callFacts,
        egressPolicy: activeEgressPolicy,
      });
      const refused = refusedByPolicy(callFacts);   // the one witness a rule acted
      return {
        call_id: origin.call_id,
        exchange_id: origin.exchange_id,
        name: origin.name,
        kind: origin.kind,
        category: origin.category.category,
        category_source: origin.category.source,
        ...(origin.category.command ? { category_command: origin.category.command } : {}),
        verified: resolved.verified,
        status: resolved.status,
        error: resolved.error,
        match_score: resolved.match_score,
        match_basis: resolved.match_basis,
        source: resolved.source,
        kernel_confirmed: resolved.kernel_confirmed,
        file_confirmed: resolved.file_confirmed,
        tier: resolved.tier,
        reported_check: real?.reported_check ?? null,
        descendant_count: real?.descendant_count ?? 0,
        // Everything the "proposed vs observed" table needs for this row:
        // what the model asked for, and the process that actually ran.
        output_index: origin.output_index,
        proposed: origin.proposed ?? null,
        // The call's own arguments, which is the only record a native file
        // tool's write leaves: it has no exec to attribute.
        args: callArgs,
        // Whether the call worked. A file claim needs this to tell a real
        // `Edit` from a failed one, and only a native file tool is ever asked:
        // it is the one call with no process to check, so its own result is
        // the only witness. Leaving it off every other call keeps the extra
        // result reading off the trace view's hot path.
        ...(NATIVE_WRITE_TOOLS.test(String(origin.name ?? ''))
          ? { succeeded: succeededForCall(resolved, callContext?.result ?? origin.result) }
          : {}),
        // The proposed command in plain English, from the same rules Sandbox
        // evidence uses (exec-narrative.mjs). Rule-only here: a model fallback
        // would spend on every trace fetch, and the raw command stays beside it.
        description: origin.kind === 'command' ? describeCommand(origin.proposed) : null,
        ...executionFields(real),
        descendants: callDescendants,
        snapshot: callSnapshot,
        // File operations the kernel saw for this call. Kept on the call so a
        // file-edit claim can be checked even when no snapshot was taken (#553).
        fileTargets: isUnique(origin) ? fileTargets.get(origin.call_id) ?? [] : [],
        file_violations: fileViolations,
        egress_violations: egressViolations,
        ...(refused.length ? { egress_refused: refused } : {}),
        // Where this call connected to, from host-observed network/dns facts
        // (hosted store only today), so exports can list destinations.
        network: callNetwork,
        ...(includeActivity ? { activity: isUnique(origin) ? activityFacts.get(origin.call_id) ?? [] : [] } : {}),
      };
    });
    // A call's reported outcome also arrives on the evidence row built from the
    // tool result above (`trace.evidence`). Carry it onto the flat call list so
    // a consumer looking at a call can tell whether it worked without having to
    // re-derive it from a result payload the store may not keep (#553 review).
    const succeededByCall = new Map(trace.evidence
      .filter((item) => item.call_id && typeof item.succeeded === 'boolean')
      .map((item) => [item.call_id, item.succeeded]));
    for (const call of trace.callVerifications) {
      if (call && typeof call.succeeded === 'boolean') continue;
      if (call && succeededByCall.has(call.call_id) && NATIVE_WRITE_TOOLS.test(String(call.name ?? ''))) {
        call.succeeded = succeededByCall.get(call.call_id);
      }
    }
    // Compare only with snapshots and calls from earlier exchanges; later
    // runs cannot corroborate a claim the model already made.
    const preceding = [];
    const precedingCalls = [];
    const inSandbox = Boolean(trace.sandboxId) || trace.callVerifications.some((entry) => entry.kernel_confirmed || entry.status === 'not_executed');
    for (const step of trace.events) {
      if (step.title.startsWith('Tool call:')) {
        const call = trace.callVerifications.find((entry) => entry.exchange_id === step.exchange_id && entry.output_index === step.output_index);
        if (call) precedingCalls.push({ exchangeId: step.exchange_id, call });
        if (call?.snapshot) preceding.push({ exchangeId: step.exchange_id, snapshot: call.snapshot, at: call.snapshot.taken_at });
        // A claim can also be corroborated by runtime file-operation evidence,
        // or by a native file tool's own path, when no snapshot was taken
        // (#553). These only ever clear a claim: `checkFileClaims` contradicts
        // on snapshots alone, because a native `Edit` writes without a process
        // and so has no runtime target to be judged against.
        const nativePath = nativeWritePath(call);
        if (nativePath) preceding.push({ exchangeId: step.exchange_id, path: nativePath, at: step.time });
        else if (call?.fileTargets?.length) preceding.push({ exchangeId: step.exchange_id, files: call.fileTargets, at: step.time });
      } else if (step.title === 'Model answer') {
        let raw; try { raw = JSON.parse(step.raw); } catch { continue; }
        const answerText = extractText(raw);
        const warnings = checkFileClaims(answerText, preceding.filter((entry) => entry.exchangeId !== step.exchange_id &&
          Number.isFinite(Date.parse(entry.at)) && Date.parse(entry.at) <= Date.parse(step.time)));
        if (warnings.length) step.fileClaims = warnings;
        const testWarnings = checkTestClaims(answerText, precedingCalls.filter((entry) => entry.exchangeId !== step.exchange_id).map((entry) => entry.call), inSandbox);
        if (testWarnings.length) step.testClaims = testWarnings;
      }
    }
  }

  // Text the agent read (a web page, a README, a file) can carry instructions
  // aimed at the model. Flag the signs on each tool result so a reviewer can
  // see what might have steered the agent (injection-check.mjs).
  for (const trace of grouped.values()) {
    for (const step of trace.events) {
      if (!step.title?.startsWith('Tool result:')) continue;
      let raw; try { raw = typeof step.raw === 'string' ? JSON.parse(step.raw) : step.raw; } catch { continue; }
      const signals = injectionSignals(toolResultText(raw));
      if (signals.length) step.injection = signals;
    }
  }

  // Codex requests include a large tool schema. Return recent traces only so the
  // live dashboard stays responsive instead of repeatedly transferring history.
  const sorted = [...grouped.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const maxTraces = limit === undefined ? (includeHistory ? 100 : 10) : limit;
  const result = turnId || !maxTraces ? sorted : sorted.slice(0, maxTraces);
  // Every request resends the whole conversation, so each earlier item comes
  // back once per later request: a long Claude Code session made one prompt
  // tens of MB, fetched every few seconds. An item is sent in full once; a
  // repeat keeps only where it sits and names the item that has the rest
  // (content_of).
  for (const trace of result) {
    const first = new Map();
    trace.evidence = trace.evidence.map((item) => {
      const key = `${item.kind}\0${item.label}\0${item.content ?? item.preview ?? ''}`;
      if (!first.has(key)) { first.set(key, item.id); return item; }
      return { id: item.id, exchange_id: item.exchange_id, index: item.index, kind: item.kind, label: item.label, call_id: item.call_id ?? null, content_of: first.get(key) };
    });
  }
  for(const trace of result) {
    if(turnId && ['active','open','running'].includes(trace.status))trace.captureComplete=false;
    trace.captureHealth=await db.captureHealth?.(trace.sandboxId ?? trace.id,
    {since:Date.parse(trace.startedAt),until:Date.parse(trace.endedAt)});
    trace.claimFlags = detectBuildInstallClaims(trace);
    // The policy over the whole run: its mode, what it reached, what it denied.
    const policy = egressResolved.get(trace);
    if (policy) {
      const calls = trace.callVerifications ?? [];
      const denied = calls.flatMap((call) => call.egress_violations ?? []);
      trace.egress_policy = { mode: policy.mode, default: policy.default, enforced: false,
        rules: (policy.rules ?? []).length, destinations: [...new Set(calls.flatMap((call) => call.network ?? []))].sort(),
        violations: denied.length, denied: denied.map((v) => v.destination) };
    }
    // A rule the parser could not read means the run is judged by no policy at
    // all. The message goes on its own key, not inside `egress_policy`: that
    // shape is `EgressSummary`, and the dashboard reads `destinations.length`
    // and `denied.includes` off it unguarded (tool-calls-view.tsx). A summary
    // carrying only an error would throw there. An unset `egress_policy` is
    // already the documented way to say "judged by nothing".
    const egressError = egressErrors.get(trace);
    if (egressError) trace.egress_policy_error = egressError;
  }
  return result;
}
