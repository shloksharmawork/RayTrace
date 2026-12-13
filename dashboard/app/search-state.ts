export const RANGES = [
  { id: '24h', label: 'Last 24h', ms: 86_400_000 },
  { id: '7d', label: 'Last 7d', ms: 7 * 86_400_000 },
  { id: '30d', label: 'Last 30d', ms: 30 * 86_400_000 },
  { id: 'all', label: 'All time', ms: null },
] as const;

export type RangeId = typeof RANGES[number]['id'] | 'custom';
export type CustomWindow = { from: number; to: number };

export type SearchState = {
  input: string;
  query: string;
  range: RangeId;
  custom: CustomWindow | null;
  offset: number;
};

/** Failure clusters are optional; an unavailable endpoint must not hide search results. */
export async function optionalSignatures<T>(request: Promise<Response>): Promise<T | null> {
  try {
    const response = await request;
    return response.ok ? await response.json() as T : null;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return null;
  }
}

/** Initial state for SearchView: defaults to the 7d window and offset 0. */
export function createSearchState(initialQuery = ''): SearchState {
  return {
    input: initialQuery,
    query: initialQuery,
    range: '7d',
    custom: null,
    offset: 0,
  };
}

/** Updates query and input after a submit/facet/cluster click while keeping the active time window. */
export function applySubmittedQuery(state: SearchState, next: string): SearchState {
  return { ...state, input: next, query: next, offset: 0 };
}

/** Syncs externally changed URL/sidebar queries while preserving the user's active time window. */
export function syncExternalQuery(state: SearchState, nextInitialQuery: string): SearchState {
  return { ...state, input: nextInitialQuery, query: nextInitialQuery, offset: 0 };
}

/** Changes the preset time window and resets pagination to the first page. */
export function selectTimeRange(state: SearchState, range: RangeId): SearchState {
  return { ...state, range, custom: null, offset: 0 };
}

/** Zooms into a histogram bucket and resets pagination to the first page. */
export function zoomToBucket(state: SearchState, start: number, bucketMs: number,
  bounds?: { from: number | null; to: number | null },
): SearchState {
  const end = start + bucketMs - 1;
  const from = Math.max(start, bounds?.from ?? start);
  const to = Math.min(end, bounds?.to ?? end);
  return { ...state, range: 'custom', custom: { from, to }, offset: 0 };
}

const FIELD_ALIAS_GROUPS: Record<string, string[]> = {
  outcome: ['outcome', 'status'],
  status: ['outcome', 'status'],
  exit_code: ['exit_code', 'exit'],
  exit: ['exit_code', 'exit'],
  http_status: ['http_status', 'http'],
  http: ['http_status', 'http'],
  signature: ['signature', 'sig'],
  sig: ['signature', 'sig'],
};

function splitPipePrefix(query: string): [string, string | null] {
  let quoted = false;
  for (let i = 0; i < query.length; i += 1) {
    if (query[i] === '"') quoted = !quoted;
    else if (query[i] === '|' && !quoted) return [query.slice(0, i), query.slice(i)];
  }
  return [query, null];
}

/** Replace (or append) a facet filter while removing any field aliases and preserving pipes. */
export function withFilter(query: string, field: string, value: string): string {
  const [head, pipe] = splitPipePrefix(query);
  const aliases = FIELD_ALIAS_GROUPS[field.toLowerCase()] ?? [field];
  // Split only on unquoted whitespace, retaining the original quoted text.
  // Whole-token matching keeps filter-shaped words inside phrases literal.
  const tokens = head.match(/(?:[^\s"]|"[^"]*(?:"|$))+/g) ?? [];
  const cleaned = tokens.filter((token) => {
    const bare = token.replace(/^-/, '').toLowerCase();
    if (aliases.includes('outcome') && /^(?:failed|failure)$/.test(bare)) return false;
    return !aliases.some((alias) => bare.startsWith(`${alias}:`));
  }).join(' ');
  const formatted = /[\s|]/.test(value) ? `"${value.replace(/"/g, '')}"` : value;
  const nextHead = `${cleaned} ${field}:${formatted}`.trim();
  return pipe ? `${nextHead} ${pipe.trim()}` : nextHead;
}

/** Formats histogram and timechart bucket labels, including time of day for sub-day spans. */
export function bucketLabel(t: number, bucketMs = 86_400_000): string {
  // Search groups whole days at UTC midnight, regardless of the viewer's zone.
  const start = new Date(t);
  if (bucketMs % 86_400_000 === 0) {
    return start.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }) + ' UTC';
  }
  if (bucketMs > 86_400_000) return start.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  return start.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

/** Clears the custom histogram zoom back to the default 7d window and resets pagination. */
export function clearCustomRange(state: SearchState): SearchState {
  return { ...state, range: '7d', custom: null, offset: 0 };
}

/** Positions sorted bucket starts by elapsed time, leaving room for empty buckets. */
export function bucketCoordinates(times: readonly number[], bucketMs: number, width: number) {
  const start = times[0] ?? 0;
  const end = times.at(-1) ?? start;
  const slot = width / ((end - start) / bucketMs + 1);
  return { slot, centers: times.map(time => (time - start) / bucketMs * slot + slot / 2) };
}
