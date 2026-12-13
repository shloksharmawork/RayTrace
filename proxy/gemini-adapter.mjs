// Gemini CLI adapter (#181): normalizes Gemini generateContent/streamGenerateContent
// exchanges into RayTrace's standard shape for evidence storage, trace-view, and exports.
import { createHash } from 'node:crypto';

const TOOL_NAME_MAP = {
  run_shell_command: 'Bash', shell: 'Bash', execute_command: 'Bash',
  read_file: 'Read', write_file: 'Write', replace: 'Edit', edit_file: 'Edit',
  glob: 'Glob', list_directory: 'LS', search_file_content: 'Grep', grep_search: 'Grep',
};

export const normalizeGeminiToolName = (name) => TOOL_NAME_MAP[String(name ?? '').trim().toLowerCase()] || String(name ?? '').trim() || 'tool';
export const isGeminiExchange = (row) => Boolean(row && (row.provider === 'gemini'
  || (typeof row.route === 'string' && /\/models\/[^/]+:(?:stream)?[Gg]enerateContent/.test(row.route))
  || Array.isArray(row.request?.payload?.contents) || Array.isArray(row.response?.payload?.candidates)
  || (Array.isArray(row.response?.payload) && row.response.payload.some((e) => Array.isArray(e?.candidates)))
  || (Array.isArray(row.response?.payload?.events) && row.response.payload.events.some((e) => Array.isArray(e?.candidates)))));

const FAILED_FINISH_REASONS = new Set([
  'SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII',
  'MALFORMED_FUNCTION_CALL', 'IMAGE_SAFETY', 'UNEXPECTED_TOOL_CALL', 'TOO_MANY_TOOL_CALLS',
]);

export function geminiStatus(events, hasCandidates) {
  if (events.some((ev) => ev?.error)) return 'failed';
  const finishReason = events.findLast((ev) => ev?.candidates?.[0]?.finishReason)?.candidates?.[0]?.finishReason
    ?? events.findLast((ev) => ev?.candidates?.some((c) => c?.finishReason))?.candidates?.findLast((c) => c?.finishReason)?.finishReason
    ?? null;
  if (finishReason === 'MAX_TOKENS') return 'incomplete';
  if (finishReason && FAILED_FINISH_REASONS.has(String(finishReason).toUpperCase())) return 'failed';
  return hasCandidates ? 'completed' : undefined;
}

const stableCallId = (scope, idx, name) => `gemini_${createHash('sha1').update(`${scope ?? ''}:${idx}:${name}`).digest('hex').slice(0, 12)}`;
const textOf = (parts) => (Array.isArray(parts) ? parts.filter((p) => typeof p?.text === 'string' && !p?.thought).map((p) => p.text).join('') : '');

/** Normalizes a Gemini exchange (JSON or SSE stream) into `{ request, response, metrics }`. */
export function normalizeGeminiExchange(row) {
  if (!isGeminiExchange(row)) return row;
  const reqPayload = row.request?.payload ?? {}, resPayload = row.response?.payload ?? {};
  const scope = row.session_id ?? row.span_id ?? 'gemini';
  const input = [], callIdsByName = new Map();
  let callCounter = 0;

  for (const turn of reqPayload.contents ?? []) {
    const parts = Array.isArray(turn?.parts) ? turn.parts : [], text = textOf(parts);
    if (text) input.push({ role: turn?.role === 'model' ? 'assistant' : 'user', type: 'message', content: text });
    for (const part of parts) {
      if (part?.functionCall) {
        const raw = part.functionCall.name, id = part.functionCall.id || stableCallId(scope, callCounter++, raw);
        (callIdsByName.get(raw) ?? callIdsByName.set(raw, []).get(raw)).push(id);
      } else if (part?.functionResponse) {
        const raw = part.functionResponse.name, queue = callIdsByName.get(raw);
        const callId = part.functionResponse.id || (queue?.length ? queue.shift() : stableCallId(scope, callCounter++, raw));
        const resp = part.functionResponse.response;
        input.push({ type: 'function_call_output', call_id: callId, output: typeof resp === 'string' ? resp : JSON.stringify(resp ?? {}), ...(resp?.error ? { is_error: true } : {}) });
      }
    }
  }

  const arrayStream = Array.isArray(resPayload);
  const events = Array.isArray(resPayload.events) ? resPayload.events : arrayStream ? resPayload : [resPayload];
  const candidateParts = events.flatMap((ev) => ev?.candidates?.[0]?.content?.parts ?? []);
  const output = [], answerText = textOf(candidateParts);
  if (answerText) output.push({ type: 'message', role: 'assistant', content: answerText });
  for (const part of candidateParts) {
    if (!part?.functionCall) continue;
    const raw = part.functionCall.name;
    output.push({ type: 'function_call', call_id: part.functionCall.id || stableCallId(scope, callCounter++, raw), name: normalizeGeminiToolName(raw), arguments: JSON.stringify(part.functionCall.args ?? {}) });
  }

  const sysText = textOf(reqPayload.systemInstruction?.parts);
  const model = reqPayload.model || (/\/models\/([^/:]+)/.exec(row.route ?? '')?.[1]) || 'gemini';
  const usage = (!arrayStream && resPayload.usageMetadata) ? resPayload.usageMetadata : events.findLast((e) => e?.usageMetadata)?.usageMetadata;
  const metrics = row.metrics ?? (usage ? { input_tokens: usage.promptTokenCount ?? 0, output_tokens: usage.candidatesTokenCount ?? 0, cached_input_tokens: usage.cachedContentTokenCount ?? 0, cost: null } : undefined);
  const hasCandidates = Boolean((!arrayStream && resPayload.candidates?.length) || events.some((e) => e?.candidates?.length));
  const baseResponse = arrayStream ? { stream: true, events: resPayload } : resPayload;
  return {
    ...row,
    ...(metrics ? { metrics } : {}),
    request: { ...row.request, payload: { ...reqPayload, model, ...(sysText ? { instructions: sysText } : {}), input } },
    response: { ...row.response, payload: { ...baseResponse, status: baseResponse.status ?? geminiStatus(events, hasCandidates), output } },
  };
}
