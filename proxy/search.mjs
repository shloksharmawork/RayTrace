/**
 * Splunk-style search over the derived `search_events` index
 * (proxy/schema/search.sql, filled by evidence-store.mjs).
 *
 * Query shape: free text + `field:value` filters + one optional pipe.
 *   outcome:failed tool:Bash "permission denied"
 *   reported:ok observed:failed          (agent said ok, sandbox saw fail)
 *   exit:127 | stats count by command
 *   failed | timechart count by model span=1d
 *
 * Fields: outcome (failed|ok|unknown), reported, observed, tool, model,
 * category, kind (call|turn|proxy_error), provider, exit / exit:>=1,
 * http / http:>=400, file:<substring>, signature:<prefix>, session,
 * after:YYYY-MM-DD, before:YYYY-MM-DD. Bare `failed` means outcome:failed.
 * Prefix any filter or word with `-` to negate. Trailing `*` = prefix.
 *
 * Outcomes never upgrade missing evidence: no result and no observed
 * process is `unknown`, matching processOutcome/toolResultStatus.
 */
import { toolResultStatus } from './tool-metadata.mjs';

// ------------------------------------------------------------ outcomes

/** toolResultStatus label -> index outcome. A returned result with no
 * error marker is the agent being told it worked: reported ok. */
export function reportedOutcome(resultItem) {
  if (resultItem == null) return 'unknown';
  const status = toolResultStatus(resultItem);
  if (status === 'Failed' || status === 'Cancelled') return 'failed';
  if (status === 'Successful' || status === 'Result received') return 'ok';
  return 'unknown'; // Still running / No output / Output omitted
}

/** processOutcome status (evidence-store) -> index outcome. */
export function observedOutcome(processStatus) {
  if (processStatus === 'failed') return 'failed';
  if (processStatus === 'completed') return 'ok';
  return 'unknown';
}

/** Failed wins; ok needs at least one witness and no failure. */
export function combineOutcomes(reported, observed) {
  if (reported === 'failed' || observed === 'failed') return 'failed';
  if (reported === 'ok' || observed === 'ok') return 'ok';
  return 'unknown';
}

// ------------------------------------------------------------ text

const MAX_INDEX_TEXT = 64_000;

/** Head+tail cap so one giant tool result cannot bloat the index. */
export function clipText(text, max = MAX_INDEX_TEXT) {
  const value = typeof text === 'string' ? text : '';
  if (value.length <= max) return value;
  const head = Math.floor(max * 0.7);
  return `${value.slice(0, head)}\n…[clipped]…\n${value.slice(-(max - head))}`;
}

/** Flatten a stored payload (any JSON shape) into searchable text. */
export function payloadToText(value, depth = 0) {
  if (value == null || depth > 6) return '';
  if (typeof value === 'string') {
    // Arguments/results are often JSON strings: index their inner text too.
    if ((value.startsWith('{') || value.startsWith('[')) && value.length > 1) {
      try { const inner = payloadToText(JSON.parse(value), depth + 1); if (inner) return inner; } catch { /* keep raw */ }
    }
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((item) => payloadToText(item, depth + 1)).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    const preferred = ['text', 'content', 'output', 'command', 'cmd', 'script', 'message', 'error']
      .map((key) => payloadToText(value[key], depth + 1)).filter(Boolean);
    if (preferred.length) return preferred.join('\n');
    return Object.values(value).map((item) => payloadToText(item, depth + 1)).filter(Boolean).join('\n');
  }
  return '';
}

const PATH_KEYS = new Set(['path', 'file_path', 'filepath', 'file', 'filename', 'cwd', 'workdir',
  'directory', 'dir', 'target', 'source', 'destination', 'old_path', 'new_path', 'notebook_path']);

/** File paths named in tool arguments (for file: search). */
export function extractFilePaths(value, out = new Set(), depth = 0) {
  if (value == null || depth > 6 || out.size > 40) return out;
  if (typeof value === 'string' && (value.startsWith('{') || value.startsWith('['))) {
    try { return extractFilePaths(JSON.parse(value), out, depth + 1); } catch { return out; }
  }
  if (Array.isArray(value)) { for (const item of value) extractFilePaths(item, out, depth + 1); return out; }
  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && PATH_KEYS.has(key.toLowerCase()) && item.length <= 1024) out.add(item);
      else extractFilePaths(item, out, depth + 1);
    }
  }
  return out;
}

/** Path-like tokens in free text (a Bash command naming src/parser.js),
 * so file: works for shell tools too, not only file-tool arguments. */
export function pathsFromText(text, out = new Set()) {
  for (const match of String(text ?? '').matchAll(/(?<![\w/.-])((?:(?:\.?\.?\/)?(?:[\w@+~-]+\/)+|\.{1,2}\/)[\w@+~-]+(?:\.[\w@+~-]+)+)\b/gi)) {
    if (out.size > 40) break;
    out.add(match[1]);
  }
  return out;
}

/** The command a call proposed, for display + `stats by command`.
 * Deliberately small: full rendering lives in trace-view. */
export function commandTextOf(args) {
  let value = args;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return value.slice(0, 400); } }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const cmd = value.cmd ?? value.command ?? value.script;
    if (Array.isArray(cmd)) return cmd.map(String).join(' ').slice(0, 400);
    if (typeof cmd === 'string' && cmd.trim()) return cmd.trim().slice(0, 400);
    const file = value.file_path ?? value.path ?? value.file;
    if (typeof file === 'string') return file.slice(0, 400);
  }
  if (Array.isArray(value)) return value.map(String).join(' ').slice(0, 400);
  return '';
}

// ------------------------------------------------------------ query parsing

const FIELD_ALIASES = { status: 'outcome', exit: 'exit_code', http: 'http_status', sig: 'signature' };
const KNOWN_FIELDS = new Set(['outcome', 'reported', 'observed', 'tool', 'model', 'category', 'kind',
  'provider', 'agent', 'exit_code', 'http_status', 'signature', 'file', 'session', 'after', 'before']);

// The values these columns can hold, mirrored from the CHECK constraints in
// schema/search.sql and the field list in the docstring above. A value outside
// them compiles to an equality that can never match, so the query answered
// "no matching events" for something the user plainly misspelled.
const ENUM_VALUES = {
  outcome: ['failed', 'ok', 'unknown'],
  reported: ['failed', 'ok', 'unknown'],
  observed: ['failed', 'ok', 'unknown'],
  kind: ['call', 'turn', 'proxy_error'],
};

function splitPipe(input) {
  let quoted = false;
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] === '"') quoted = !quoted;
    else if (input[i] === '|' && !quoted) return [input.slice(0, i), input.slice(i + 1)];
  }
  return [input, null];
}

function tokenize(input) {
  const tokens = [];
  const pattern = /(-)?(?:([a-z_]+):)?"([^"]*)"|(-)?(\S+)/gi;
  let match;
  while ((match = pattern.exec(input)) !== null) {
    if (match[3] !== undefined) tokens.push({ value: match[2] ? `${match[2]}:${match[3]}` : match[3], phrase: !match[2], quoted: true, negated: Boolean(match[1]) });
    else tokens.push({ value: match[5], phrase: false, quoted: false, negated: Boolean(match[4]) });
  }
  return tokens;
}

function parsePipe(text, errors) {
  if (text == null) return null;
  const trimmed = text.trim();
  let m = trimmed.match(/^stats\s+(count|avg\s*\(\s*duration\s*\))(?:\s+by\s+([a-z_]+))?$/i);
  if (m) return { type: 'stats', agg: /^avg/i.test(m[1]) ? 'avg_duration' : 'count', by: m[2]?.toLowerCase() ?? null };
  m = trimmed.match(/^timechart\s+count(?:\s+by\s+([a-z_]+))?(?:\s+span=(\d+)([mhd]))?$/i);
  if (m) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[(m[3] ?? 'd').toLowerCase()];
    const spanMs = unit * Number(m[2] ?? 1);
    if (!Number.isSafeInteger(spanMs) || spanMs <= 0) {
      errors.push('Timechart span is out of range. Use a positive number of minutes, hours, or days.');
      return null;
    }
    return { type: 'timechart', by: m[1]?.toLowerCase() ?? null, spanMs };
  }
  errors.push(`Unsupported pipe: | ${trimmed.slice(0, 60)}`);
  return null;
}

export function parseSearchQuery(input = '') {
  const errors = [];
  const [head, pipeText] = splitPipe(String(input ?? ''));
  const text = [];
  const filters = [];
  for (const token of tokenize(head)) {
    if (!token.phrase) {
      const bare = token.value.toLowerCase();
      if (!token.quoted && (bare === 'failed' || bare === 'failure')) { filters.push({ field: 'outcome', value: 'failed', negated: token.negated }); continue; }
      const fieldMatch = /^[a-z][a-z0-9+.-]*:\/\//i.test(token.value) ? null : token.value.match(/^([a-z_]+):(.*)$/i);
      if (fieldMatch) {
        const field = FIELD_ALIASES[fieldMatch[1].toLowerCase()] ?? fieldMatch[1].toLowerCase();
        if (KNOWN_FIELDS.has(field)) {
          if ((field === 'after' || field === 'before') && dateBound(fieldMatch[2], field === 'before') == null) {
            errors.push(`Invalid ${field} date: ${fieldMatch[2] || '(empty)'}`);
          }
          if ((field === 'exit_code' || field === 'http_status') && numericBound(fieldMatch[2]) == null) {
            errors.push(`Invalid ${field} number: ${fieldMatch[2] || '(empty)'}`);
          }
          // A known field with no value compiled to a filter nothing could
          // satisfy — `tool:` became `tool_name = ''`, and `file:` became
          // `LIKE '%%'`, which matched everything. Either way the query answered
          // confidently and wrongly. Dates and numbers already named the empty
          // value; the rest now do too.
          if (!fieldMatch[2].trim() && field !== 'after' && field !== 'before'
            && field !== 'exit_code' && field !== 'http_status') {
            errors.push(`Invalid ${field} filter: (empty)`);
          }
          // The value itself can also be one the column can never hold.
          const allowed = ENUM_VALUES[field];
          if (allowed) {
            const value = fieldMatch[2].trim().toLowerCase();
            // `*` and a trailing `*` are the documented prefix form.
            const prefix = value.endsWith('*');
            const bare = prefix ? value.slice(0, -1) : value;
            if (bare && !allowed.some((option) => (prefix ? option.startsWith(bare) : option === bare))) {
              errors.push(`Invalid ${field} value: ${fieldMatch[2]} (expected ${allowed.join(', ')})`);
            }
          }
          filters.push({ field, value: allowed ? fieldMatch[2].trim() : fieldMatch[2], negated: token.negated });
          continue;
        }
        errors.push(`Unknown field: ${fieldMatch[1]}`);
      }
    }
    const phrase = token.phrase || token.quoted;
    const prefix = !phrase && token.value.endsWith('*') && token.value.length > 1;
    // An empty term matches nothing, so its negation matched everything: `-\"\"`
    // returned the whole db and reported no error at all.
    if (!token.value.trim()) { errors.push('Invalid search term: (empty)'); continue; }
    text.push({ value: prefix ? token.value.slice(0, -1) : token.value, phrase, prefix, negated: token.negated });
  }
  // The pipe's own errors are kept apart: a rejected pipe keeps its documented
  // fallback to events mode (proxy/search-timechart-span.test.mjs), while a
  // rejected filter must not be answered at all.
  const pipeErrors = [];
  const pipe = parsePipe(pipeText, pipeErrors);
  return { text, filters, pipe, errors: [...errors, ...pipeErrors], pipeErrors };
}

// ------------------------------------------------------------ SQL building

const EQUALITY = { outcome: 'outcome', reported: 'outcome_reported', observed: 'outcome_observed',
  tool: 'tool_name', model: 'model', category: 'category', kind: 'kind', provider: 'provider', agent: 'agent' };
const NUMERIC = { exit_code: 'exit_code', http_status: 'http_status' };

const likeEscape = (value) => value.replace(/[%_\\]/g, '\\$&');

function numericBound(value) {
  const match = /^(>=|<=|>|<)?(-?\d+)$/.exec(value);
  if (!match || !Number.isSafeInteger(Number(match[2]))) return null;
  return { operator: match[1] ?? '=', number: Number(match[2]) };
}

function dateBound(input, upper) {
  const value = input.trim();
  if (!value) return null;
  const ms = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const isoDay = /^(\d{4}-\d{2}-\d{2})(?:$|[Tt ])/u.exec(value)?.[1];
  const dayMs = isoDay == null ? null : Date.parse(`${isoDay}T00:00:00Z`);
  if (isoDay != null && (!Number.isFinite(dayMs) || new Date(dayMs).toISOString().slice(0, 10) !== isoDay)) return null;
  // A bare date for `before:` means the end of that day.
  return upper && /^\d{4}-\d{2}-\d{2}$/.test(value) ? ms + 86_399_999 : ms;
}

/** WHERE clause + params for the parsed filters and time range.
 * `exclude` drops one field's filters (for facet counts). */
function buildWhere(parsed, { fromMs = null, toMs = null, session = null, exclude = null } = {}) {
  const clauses = [];
  const params = [];
  for (const filter of parsed.filters) {
    if (filter.field === exclude) continue;
    const clauseIndex = clauses.length;
    const not = filter.negated ? 'NOT ' : '';
    if (filter.field === 'after' || filter.field === 'before') {
      const upper = filter.field === 'before';
      const bound = dateBound(filter.value, upper);
      if (bound != null) { clauses.push(`${not}(ts_ms ${upper ? '<=' : '>='} ?)`); params.push(bound); }
      else { clauses.push('0=1'); }
      continue;
    }
    if (EQUALITY[filter.field]) {
      const column = EQUALITY[filter.field];
      if (filter.value.endsWith('*')) { clauses.push(`${not}(${column} LIKE ? ESCAPE '\\')`); params.push(`${likeEscape(filter.value.slice(0, -1))}%`); }
      else { clauses.push(`${not}(LOWER(COALESCE(${column},'')) = LOWER(?))`); params.push(filter.value); }
    } else if (NUMERIC[filter.field]) {
      const bound = numericBound(filter.value);
      if (bound) { clauses.push(`${not}(${NUMERIC[filter.field]} ${bound.operator} ?)`); params.push(bound.number); }
      else { clauses.push('0=1'); }
    } else if (filter.field === 'file') {
      clauses.push(`${not}(file_paths LIKE ? ESCAPE '\\')`); params.push(`%${likeEscape(filter.value.replace(/\*/g, ''))}%`);
    } else if (filter.field === 'signature') {
      clauses.push(`${not}(failure_signature LIKE ? ESCAPE '\\')`); params.push(`${likeEscape(filter.value.replace(/\*/g, ''))}%`);
    } else if (filter.field === 'session') {
      if (filter.value.endsWith('*')) {
        const prefix = `${likeEscape(filter.value.slice(0, -1))}%`;
        clauses.push(`${not}(session_id LIKE ? ESCAPE '\\' OR session_external LIKE ? ESCAPE '\\')`);
        params.push(prefix, prefix);
      } else {
        clauses.push(`${not}(session_id = ? OR session_external = ?)`);
        params.push(filter.value, filter.value);
      }
    }
    // A missing field does not match, so its negation must include the event.
    if (filter.negated && clauses.length > clauseIndex) {
      clauses[clauseIndex] = `COALESCE(${clauses[clauseIndex]}, 1)`;
    }
  }
  if (session != null) { clauses.push('(session_id = ? OR session_external = ?)'); params.push(session, session); }
  if (fromMs != null) { clauses.push('ts_ms >= ?'); params.push(fromMs); }
  if (toMs != null) { clauses.push('ts_ms <= ?'); params.push(toMs); }
  return { where: clauses.length ? clauses.join(' AND ') : '1=1', params };
}

const ftsTerm = (term) => `"${term.value.replace(/"/g, '""')}"${term.prefix ? '*' : ''}`;

function ftsClauses(parsed) {
  const positives = parsed.text.filter((term) => !term.negated);
  const negatives = parsed.text.filter((term) => term.negated);
  return {
    match: positives.length ? positives.map(ftsTerm).join(' AND ') : null,
    excludeMatch: negatives.length ? negatives.map(ftsTerm).join(' OR ') : null,
  };
}

function baseFrom(match) {
  return match
    ? 'FROM search_events se JOIN search_fts ON search_fts.rowid = se.rowid AND search_fts MATCH ?'
    : 'FROM search_events se';
}

/** Full WHERE across the events alias, FTS match first in params. */
function scopedWhere(parsed, range, { exclude = null } = {}) {
  const { match, excludeMatch } = ftsClauses(parsed);
  const built = buildWhere(parsed, { ...range, exclude });
  // Free-text exclusions stay out of facet-exclusion logic: always applied.
  const extra = excludeMatch ? ' AND se.rowid NOT IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?)' : '';
  const params = [...(match ? [match] : []), ...built.params.map((p) => p), ...(excludeMatch ? [excludeMatch] : [])];
  // buildWhere columns are unqualified; qualify for the joined query.
  const where = built.where.replace(/(^|[^.\w])(outcome_reported|outcome_observed|outcome|tool_name|model|category|kind|provider|agent|exit_code|http_status|file_paths|failure_signature|session_id|session_external|ts_ms)\b/g, '$1se.$2');
  return { from: baseFrom(match), where: `${where}${extra}`, params, hasText: Boolean(match) };
}

const commandText = "ltrim(replace(se.command_text, char(9), ' '))";
const GROUP_EXPR = {
  tool: 'se.tool_name', model: 'se.model', category: 'se.category', outcome: 'se.outcome',
  status: 'se.outcome', agent: 'se.agent', sig: 'se.failure_signature',
  reported: 'se.outcome_reported', observed: 'se.outcome_observed', kind: 'se.kind',
  provider: 'se.provider', exit: 'CAST(se.exit_code AS TEXT)', exit_code: 'CAST(se.exit_code AS TEXT)',
  http: 'CAST(se.http_status AS TEXT)', http_status: 'CAST(se.http_status AS TEXT)', signature: 'se.failure_signature',
  command: `substr(${commandText}, 1, instr(${commandText} || ' ', ' ') - 1)`,
  day: "date(se.ts_ms / 1000, 'unixepoch')",
};

function runStats(db, parsed, range) {
  const { pipe } = parsed;
  const { from, where, params } = scopedWhere(parsed, range);
  const expr = pipe.by && Object.hasOwn(GROUP_EXPR, pipe.by) ? GROUP_EXPR[pipe.by] : null;
  if (pipe.by && !expr) return { mode: pipe.type, rows: [], error: `Cannot group by ${pipe.by}` };
  if (pipe.type === 'stats') {
    const averaging = pipe.agg === 'avg_duration';
    const aggregate = averaging ? 'ROUND(AVG(se.duration_ms)) AS v, COUNT(se.duration_ms) AS sample_count' : 'COUNT(*) AS v';
    const sql = expr
      ? `SELECT ${expr} AS k, ${aggregate}, COUNT(*) AS n ${from} WHERE ${where} GROUP BY k ORDER BY ${averaging ? 'v DESC' : 'n DESC'} LIMIT 50`
      : `SELECT NULL AS k, ${aggregate}, COUNT(*) AS n ${from} WHERE ${where}`;
    const rows = db.prepare(sql).all(...params).map((r) => ({
      key: r.k ?? (pipe.by ? '(none)' : '(all)'),
      value: averaging ? r.v : (r.v ?? 0),
      count: r.n,
      ...(averaging ? { sample_count: r.sample_count } : {}),
    }));
    return { mode: 'stats', agg: pipe.agg, by: pipe.by, rows };
  }
  // timechart
  const bucket = `(se.ts_ms / ${pipe.spanMs}) * ${pipe.spanMs}`;
  const rows = db.prepare(`SELECT ${bucket} AS t, ${expr ? `${expr} AS k,` : 'NULL AS k,'} COUNT(*) AS n ${from} WHERE ${where} GROUP BY t${expr ? ', k' : ''} ORDER BY t`).all(...params);
  const noneLabel = pipe.by ? '(none)' : '(all)';
  const seriesTotals = new Map();
  for (const row of rows) seriesTotals.set(row.k, (seriesTotals.get(row.k) ?? 0) + row.n);
  const groups = [...seriesTotals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([key]) => key);
  const series = groups.map((key) => key ?? noneLabel);
  // Data keys are separate from labels: a model named "t" must not replace the timestamp.
  const seriesKeys = groups.map((_, index) => `s${index}`);
  const groupKeys = new Map(groups.map((key, index) => [key, seriesKeys[index]]));
  const remainderKey = `s${groups.length}`;
  if (seriesTotals.size > groups.length) {
    series.push(series.includes('other') ? 'other (remaining)' : 'other');
    seriesKeys.push(remainderKey);
  }
  const byTime = new Map();
  for (const row of rows) {
    const key = groupKeys.get(row.k) ?? remainderKey;
    if (!byTime.has(row.t)) byTime.set(row.t, { t: row.t });
    byTime.get(row.t)[key] = (byTime.get(row.t)[key] ?? 0) + row.n;
  }
  return { mode: 'timechart', by: pipe.by, spanMs: pipe.spanMs, series, seriesKeys, rows: [...byTime.values()] };
}

function facet(db, parsed, range, field, column, limit) {
  const scoped = scopedWhere(parsed, range, { exclude: field });
  return db.prepare(`SELECT ${column} AS k, COUNT(*) AS n ${scoped.from} WHERE ${scoped.where} GROUP BY k ORDER BY n DESC LIMIT ${limit}`)
    .all(...scoped.params).filter((row) => row.k !== null && row.k !== '').map((row) => ({ value: String(row.k), count: row.n }));
}

/** Materialize the matching rowids once (temp table, per connection).
 * Summary, histogram and facets then aggregate only the matched set
 * instead of re-evaluating the filters (FTS MATCH, LIKE) once per
 * aggregate. Safe because runSearch is fully synchronous: no other
 * search can interleave between the refill and the reads. */
function materialize(db, parsed, range) {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS _raytace_m (rid INTEGER PRIMARY KEY, ts_ms INTEGER, rank REAL)');
  const scoped = scopedWhere(parsed, range);
  db.exec('DELETE FROM _raytace_m');
  db.prepare(`INSERT INTO _raytace_m (rid, ts_ms, rank)
    SELECT se.rowid, se.ts_ms, ${scoped.hasText ? 'bm25(search_fts)' : '0'} ${scoped.from} WHERE ${scoped.where}`)
    .run(...scoped.params);
  return scoped;
}

function facetFromMatches(db, column, limit) {
  return db.prepare(`SELECT ${column} AS k, COUNT(*) AS n FROM _raytace_m m JOIN search_events se ON se.rowid = m.rid
      GROUP BY k ORDER BY n DESC LIMIT ${limit}`)
    .all().filter((row) => row.k !== null && row.k !== '').map((row) => ({ value: String(row.k), count: row.n }));
}

function boundedInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  const finite = Number.isFinite(number) ? number : fallback;
  return Math.trunc(Math.min(Math.max(finite || fallback, minimum), maximum));
}

/**
 * Run one search against the evidence db (node:sqlite handle).
 * Events mode returns hits + facets + histogram + summary; a pipe
 * returns its aggregation instead.
 */
/** The shape `runSearch` returns in events mode, with nothing matched. */
function emptyResult(query, parsed, limit, offset) {
  return {
    mode: 'events', query, errors: parsed.errors, total: 0,
    limit, offset, hits: [],
    summary: { total: 0, failed: 0, mismatched: 0, http_errors: 0 },
    histogramBucketMs: null, histogram: [],
    facets: { outcome: [], tool: [], model: [], category: [], exit_code: [] },
  };
}

export function runSearch(db, { q = '', fromMs = null, toMs = null, session = null, limit = 50, offset = 0 } = {}) {
  const parsed = parseSearchQuery(q);
  const range = { fromMs, toMs, session };
  if (parsed.pipe) return { query: q, errors: parsed.errors, ...runStats(db, parsed, range) };

  // A rejected *filter* or *term* makes the query unanswerable. The parser drops
  // the filter from the clause list, so running the rest silently widens the
  // query instead of narrowing it: `-outcome:fail` negated nothing and matched
  // every row, `-foo:bar` became the free text `foo:bar` (which no event holds,
  // so its negation matched every row too), `-tool:` became an equality on the
  // empty string, and `-\"\"` was an empty term whose negation matched all. Every
  // one of them answered "here is everything" for a query the user had just been
  // told was invalid.
  if (parsed.errors.length > parsed.pipeErrors.length) {
    return emptyResult(q, parsed, boundedInteger(limit, 50, 1, 200), boundedInteger(offset, 0, 0, Number.MAX_SAFE_INTEGER));
  }

  const scoped = materialize(db, parsed, range);
  const MATCHED = 'FROM _raytace_m m JOIN search_events se ON se.rowid = m.rid';
  const boundedLimit = boundedInteger(limit, 50, 1, 200);
  const boundedOffset = boundedInteger(offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const total = db.prepare('SELECT COUNT(*) AS n FROM _raytace_m').get().n;
  const snippetJoin = scoped.hasText ? 'JOIN search_fts ON search_fts.rowid = se.rowid AND search_fts MATCH ?' : '';
  const snippet = scoped.hasText ? `snippet(search_fts, -1, '[', ']', '…', 18) AS snippet,` : '';
  const order = scoped.hasText ? 'm.rank, m.ts_ms DESC' : 'm.ts_ms DESC';
  const { match } = ftsClauses(parsed);
  const hits = db.prepare(`SELECT ${snippet} se.* ${MATCHED} ${snippetJoin} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...(match ? [match] : []), boundedLimit, boundedOffset)
    .map((full) => {
      // Full args/result text stays server-side; hits carry excerpts only.
      const { prompt_text, args_text, result_text, ...row } = full;
      void args_text; void result_text;
      return {
        ...row,
        snippet: row.snippet ?? null,
        ts: new Date(row.ts_ms).toISOString(),
        prompt_excerpt: (prompt_text ?? '').slice(0, 220) || null,
        error_excerpt: (row.error_text ?? '').slice(0, 400) || null,
      };
    });

  const summaryRow = db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN se.outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN (se.outcome_reported != 'unknown' AND se.outcome_observed != 'unknown'
          AND se.outcome_reported != se.outcome_observed)
        OR (se.reported_check IS NOT NULL AND se.reported_check != 'agrees') THEN 1 ELSE 0 END) AS mismatched,
      SUM(CASE WHEN se.http_status >= 400 THEN 1 ELSE 0 END) AS http_errors
    ${MATCHED}`).get();

  const spanBounds = fromMs == null
    ? db.prepare('SELECT MIN(ts_ms) AS min_ts FROM _raytace_m').get()
    : null;
  const effectiveTo = toMs ?? Date.now();
  const effectiveFrom = fromMs ?? (spanBounds?.min_ts ?? effectiveTo);
  const span = Math.max(0, effectiveTo - effectiveFrom);
  const bucketMs = span <= 2 * 86_400_000 ? 3_600_000 : span <= 120 * 86_400_000 ? 86_400_000 : 7 * 86_400_000;
  const histogram = db.prepare(`SELECT (se.ts_ms / ${bucketMs}) * ${bucketMs} AS t, COUNT(*) AS total,
      SUM(CASE WHEN se.outcome = 'failed' THEN 1 ELSE 0 END) AS failed
    ${MATCHED} GROUP BY t ORDER BY t`).all();

  // Facets from the matched set, except a facet whose own field is
  // filtered: that one re-runs without its filter so the other values
  // stay visible (standard faceted-search behavior).
  const filteredFields = new Set(parsed.filters.map((filter) => filter.field));
  const facetFor = (field, column, limit) => (filteredFields.has(field)
    ? facet(db, parsed, range, field, column, limit)
    : facetFromMatches(db, column, limit));

  return {
    mode: 'events', query: q, errors: parsed.errors, total,
    limit: boundedLimit, offset: boundedOffset, hits,
    summary: { total: summaryRow.total, failed: summaryRow.failed ?? 0, mismatched: summaryRow.mismatched ?? 0, http_errors: summaryRow.http_errors ?? 0 },
    histogramBucketMs: bucketMs,
    histogram: histogram.map((row) => ({ t: row.t, total: row.total, failed: row.failed ?? 0 })),
    facets: {
      outcome: facetFor('outcome', 'se.outcome', 5),
      tool: facetFor('tool', 'se.tool_name', 15),
      model: facetFor('model', 'se.model', 10),
      category: facetFor('category', 'se.category', 15),
      exit_code: facetFor('exit_code', 'se.exit_code', 10),
    },
  };
}

/** Top failure clusters (the failures home). */
export function topFailureSignatures(db, { fromMs = null, toMs = null, session = null, limit = 20, offset = 0 } = {}) {
  const clauses = ["outcome = 'failed'", 'failure_signature IS NOT NULL'];
  const params = [];
  if (fromMs != null) { clauses.push('ts_ms >= ?'); params.push(fromMs); }
  if (toMs != null) { clauses.push('ts_ms <= ?'); params.push(toMs); }
  if (session) { clauses.push('(session_id = ? OR session_external = ?)'); params.push(session, session); }
  const rows = db.prepare(`WITH filtered AS (
      SELECT rowid, failure_signature, signature_label, ts_ms, tool_name, exit_code, turn_id, external_call_id
      FROM search_events WHERE ${clauses.join(' AND ')}
    ),
    grouped AS (
      SELECT failure_signature AS signature,
        MAX(signature_label) AS label,
        COUNT(*) AS count, MIN(ts_ms) AS first_ms, MAX(ts_ms) AS last_ms,
        GROUP_CONCAT(DISTINCT tool_name) AS tools, GROUP_CONCAT(DISTINCT exit_code) AS exit_codes
      FROM filtered GROUP BY failure_signature ORDER BY count DESC, last_ms DESC LIMIT ? OFFSET ?
    )
    SELECT g.signature, COALESCE(s.signature_label, g.label) AS label, g.count, g.first_ms, g.last_ms, g.tools, g.exit_codes,
      s.turn_id AS sample_turn, s.external_call_id AS sample_call
    FROM grouped g
    LEFT JOIN filtered s ON s.rowid = (
      SELECT f.rowid FROM filtered f
      WHERE f.failure_signature = g.signature
      ORDER BY (f.turn_id IS NOT NULL) DESC, f.ts_ms DESC, f.rowid DESC
      LIMIT 1
    )
    ORDER BY g.count DESC, g.last_ms DESC`)
    .all(...params, boundedInteger(limit, 20, 1, 100), boundedInteger(offset, 0, 0, 1_000_000));
  return rows.map((row) => ({ ...row,
    tools: (row.tools ?? '').split(',').filter(Boolean).slice(0, 4),
    exit_codes: (row.exit_codes ?? '').split(',').filter(Boolean).slice(0, 4),
    first: new Date(row.first_ms).toISOString(), last: new Date(row.last_ms).toISOString() }));
}
