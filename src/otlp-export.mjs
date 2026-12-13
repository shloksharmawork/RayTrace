import { createHash } from 'node:crypto';

// OTLP/JSON uses hexadecimal IDs and decimal strings for 64-bit integers.
const id = (value, length) => createHash('sha256').update(value).digest('hex').slice(0, length);
const time = (value, fallback) => {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return String(BigInt(Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : fallback) * 1000000n);
};
const attrs = (values) => Object.entries(values).filter(([, value]) => value != null && (typeof value !== 'number' || Number.isFinite(value))).map(([key, value]) => ({
  key, value: typeof value === 'boolean' ? { boolValue: value } : typeof value === 'number' ? (Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }) : { stringValue: String(value) },
}));
const parseRaw = (raw) => { try { const value = typeof raw === 'string' ? JSON.parse(raw) : raw; return value && typeof value === 'object' ? value : {}; } catch { return {}; } };

export function formatTraceOtlp(trace) {
  const traceId = id(`trace:${trace.id}`, 32);
  const rootId = id(`root:${trace.id}`, 16);
  const fallback = Number.isFinite(Date.parse(trace.startedAt)) ? Math.max(0, Date.parse(trace.startedAt)) : 0;
  // kind: 1 internal, 2 server, 3 client (opentelemetry/proto/trace/v1).
  // status.code: 0 unset, 1 ok, 2 error. Leave unset unless outcome is known.
  const span = (spanId, parentSpanId, name, start, end, attributes, events = [], { kind = 1, error = false, ok = false } = {}) => {
    const startTimeUnixNano = time(start, fallback);
    const endTime = time(end || start, fallback);
    return { traceId, spanId, ...(parentSpanId ? { parentSpanId } : {}), name, kind,
      startTimeUnixNano, endTimeUnixNano: BigInt(endTime) < BigInt(startTimeUnixNano) ? startTimeUnixNano : endTime,
      attributes: attrs(attributes), status: { code: error ? 2 : ok ? 1 : 0 }, ...(events.length ? { events } : {}) };
  };
  const spans = [span(rootId, null, 'raytrace session', trace.startedAt, trace.endedAt, {
    'raytrace.trace.id': trace.id, 'raytrace.status': trace.status, 'raytrace.provider': trace.provider, 'raytrace.model': trace.model,
  }, [], { kind: 2, error: trace.status === 'failed' })];
  const requestIds = new Map();
  for (const [index, request] of (trace.requests ?? []).entries()) {
    const spanId = id(`request:${trace.id}:${index}:${request.id}`, 16);
    requestIds.set(request.id, spanId);
    spans.push(span(spanId, rootId, `chat ${request.model || 'unknown'}`, request.startedAt, request.completedAt, {
      'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': trace.provider, 'gen_ai.system': trace.provider,
      'gen_ai.request.model': request.model,
      ...(request.response_model ? { 'gen_ai.response.model': request.response_model } : {}),
      'gen_ai.usage.input_tokens': request.input_tokens, 'gen_ai.usage.output_tokens': request.output_tokens,
      'raytrace.cost.usd': request.cost, 'raytrace.trace.id': trace.id,
    }, [], { kind: 3 }));
  }
  const verifications = new Map();
  for (const entry of trace.callVerifications ?? []) {
    const key = JSON.stringify([entry.exchange_id ?? null, entry.call_id ?? null]);
    const matches = verifications.get(key) ?? [];
    matches.push(entry);
    verifications.set(key, matches);
  }
  const eventCounts = new Map();
  for (const event of trace.events ?? []) {
    if (!event.title?.startsWith('Tool call:')) continue;
    const raw = parseRaw(event.raw);
    const key = JSON.stringify([event.exchange_id ?? null, raw.call_id ?? raw.tool_use_id ?? raw.tool_call_id ?? raw.id ?? null]);
    eventCounts.set(key, (eventCounts.get(key) ?? 0) + 1);
  }
  for (const [index, event] of (trace.events ?? []).entries()) {
    if (!event.title?.startsWith('Tool call:')) continue;
    const raw = parseRaw(event.raw);
    const callId = raw.call_id ?? raw.tool_use_id ?? raw.tool_call_id ?? raw.id;
    const key = JSON.stringify([event.exchange_id ?? null, callId ?? null]);
    const candidates = verifications.get(key) ?? [];
    const matches = event.output_index == null ? [] : candidates.filter((entry) => entry.output_index === event.output_index);
    // Older traces may omit output positions; only use their evidence when
    // the exchange and call ID identify a single unambiguous call.
    const verification = matches.length === 1 ? matches[0]
      : eventCounts.get(key) === 1 && candidates.length === 1 && (event.output_index == null || candidates[0].output_index == null) ? candidates[0] : null;
    const evidence = [], children = [], toolSpanId = id(`tool:${trace.id}:${index}:${callId}`, 16);
    if (verification?.pid != null || verification?.exec_id != null) {
      evidence.push({ name: 'runtime.process', timeUnixNano: time(verification.started_at || event.time, fallback), attributes: attrs({
        'process.pid': verification.pid, 'raytrace.exec.id': verification.exec_id, 'process.exit.code': verification.exit_code,
      }) });
    }
    if (verification?.file_confirmed) evidence.push({ name: 'runtime.file.observed', timeUnixNano: time(event.time, fallback), attributes: [] });
    for (const change of verification?.snapshot?.changes ?? []) {
      evidence.push({ name: 'runtime.file.change', timeUnixNano: time(verification.snapshot.taken_at || event.time, fallback), attributes: attrs({
        'file.path': change.path, 'raytrace.file.status': change.status, 'raytrace.file.additions': change.added, 'raytrace.file.deletions': change.removed,
      }) });
    }
    for (const [factIndex, fact] of (verification?.activity ?? []).entries()) {
      if (!['file', 'network', 'dns'].includes(fact.kind)) continue;
      const factTime = fact.timestamp ?? fact.at ?? event.time;
      evidence.push({ name: `runtime.${fact.kind}`, timeUnixNano: time(factTime, fallback), attributes: attrs({
        'raytrace.activity.subject': fact.subject, 'raytrace.activity.effect': fact.effect, 'process.pid': fact.pid,
      }) });
      // A connection is a span of its own, so a viewer lists it beside the call
      // that opened it instead of folding it into that call's event list.
      if (fact.kind !== 'network' || fact.effect === 'listen') continue;
      const [address, port] = fact.port == null ? [fact.subject, null] : [fact.host || fact.ip || fact.subject, fact.port];
      children.push(span(id(`net:${trace.id}:${index}:${callId}:${factIndex}:${fact.subject}`, 16), toolSpanId,
        `connect ${fact.subject}`, factTime, factTime,
        { 'server.address': address, 'server.port': port, 'network.peer.address': fact.ip, 'raytrace.activity.effect': fact.effect }, [], {
          kind: 3, error: fact.effect === 'deny' || fact.effect === 'blocked' || Number(fact.outcomes?.refused_by_policy) > 0,
        }));
    }
    const toolError = verification?.status === 'failed' || (typeof verification?.exit_code === 'number' && verification.exit_code !== 0);
    const toolOk = verification?.verified === true && (verification.exit_code === 0
      || (verification.kind === 'file' && verification.status === 'completed'));
    spans.push(span(toolSpanId, requestIds.get(event.exchange_id) || rootId,
      `execute_tool ${raw.name || event.title.slice(11).trim()}`, verification?.started_at || event.time, verification?.ended_at || verification?.started_at || event.time,
      { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': raw.name || event.title.slice(11).trim(), 'gen_ai.tool.call.id': callId,
        'raytrace.verified': verification?.verified, 'raytrace.runtime.status': verification?.status }, evidence,
      { kind: 3, error: toolError, ok: !toolError && toolOk }));
    spans.push(...children);
  }
  return JSON.stringify({ resourceSpans: [{ resource: { attributes: attrs({ 'service.name': 'raytrace' }) }, scopeSpans: [{ scope: { name: 'raytrace.export' }, spans }] }] }, null, 2);
}

/** Posts one export to an OTLP/HTTP receiver. The endpoint may be the full
 * traces URL or a base (RAYTRACE_OTLP_ENDPOINT=http://collector:4318), in which
 * case /v1/traces is appended. Errors name the endpoint's origin and status
 * only: an endpoint URL can carry a collector's credential in its query. */
export async function sendOtlp(content, endpoint) {
  let url;
  try { url = new URL(endpoint); } catch { throw new Error('RAYTRACE_OTLP_ENDPOINT is not a URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('OTLP endpoint must use HTTP or HTTPS');
  if (!/\/v1\/traces\/?$/.test(url.pathname)) url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/traces`;
  const where = `${url.origin}${url.pathname}`;
  let response;
  try {
    response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: content, signal: AbortSignal.timeout(10000) });
  } catch (error) {
    throw new Error(`Could not reach the OTLP endpoint at ${where}: ${error?.cause?.code || error?.code || error.name || 'request failed'}`);
  }
  if (!response.ok) throw new Error(`OTLP endpoint at ${where} returned HTTP ${response.status}`);
  const result = await response.text();
  if (result) {
    let parsed;
    try { parsed = JSON.parse(result); } catch { throw new Error(`OTLP endpoint at ${where} returned invalid JSON`); }
    if (Number(parsed.partialSuccess?.rejectedSpans) > 0) throw new Error(`OTLP endpoint at ${where} rejected ${parsed.partialSuccess.rejectedSpans} spans: ${parsed.partialSuccess.errorMessage || 'no reason provided'}`);
  }
}
