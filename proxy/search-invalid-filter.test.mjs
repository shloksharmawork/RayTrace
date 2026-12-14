// A query the parser rejects must not be answered.
//
// The parser drops an invalid filter from the clause list rather than keeping a
// placeholder. Running the rest of the query therefore *widens* it instead of
// narrowing it, and every one of these returned the whole database while the
// caller was told the query was invalid:
//
//   -outcome:fail    the filter was dropped, so nothing was negated
//   -kind:calls      same
//   -foo:bar         kept as the free text `foo:bar`; no event holds it, so its
//                    negation matched every row
//   -tool:           became an equality on the empty string
//   -""              an empty term, whose negation matched everything
//
// A rejected *pipe* is different and keeps its documented fallback: the pipe is
// dropped and the plain events result comes back with the error attached. That
// is covered by proxy/search-timechart-span.test.mjs, which this must not break.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { parseSearchQuery, runSearch } from './search.mjs';

function seeded() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./schema/search.sql', import.meta.url), 'utf8'));
  const base = { session_id: 's1', indexed_at_ms: 1, outcome_reported: 'unknown', outcome_observed: 'unknown' };
  const insert = (row) => {
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO search_events (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
      .run(...keys.map((key) => row[key]));
  };
  insert({ ...base, id: 'call:1', kind: 'call', ts_ms: 1000, tool_name: 'Bash', outcome: 'failed', command_text: 'npm test' });
  insert({ ...base, id: 'call:2', kind: 'call', ts_ms: 2000, tool_name: 'Read', outcome: 'ok', command_text: 'cat a' });
  insert({ ...base, id: 'turn:1', kind: 'turn', ts_ms: 3000, tool_name: null, outcome: 'ok' });
  return db;
}

const INVALID = ['-outcome:fail', '-kind:calls', '-foo:bar', '-tool:', '-""', 'tool:', 'outcome:fail'];

test('an invalid filter or term matches nothing instead of everything', (t) => {
  const db = seeded();
  t.after(() => db.close());
  for (const q of INVALID) {
    const result = runSearch(db, { q });
    assert.equal(result.hits.length, 0, `${q} returned ${result.hits.length} hits`);
    assert.equal(result.total, 0, `${q} reported total ${result.total}`);
    assert.ok(result.errors.length > 0, `${q} reported no error`);
  }
});

test('the invalid query still returns the shape the UI reads', (t) => {
  const db = seeded();
  t.after(() => db.close());
  const result = runSearch(db, { q: '-foo:bar', limit: 10, offset: 5 });
  assert.equal(result.mode, 'events');
  assert.equal(result.limit, 10);
  assert.equal(result.offset, 5);
  assert.deepEqual(result.summary, { total: 0, failed: 0, mismatched: 0, http_errors: 0 });
  assert.deepEqual(result.facets, { outcome: [], tool: [], model: [], category: [], exit_code: [] });
  assert.deepEqual(result.histogram, []);
});

test('the positive form and the valid negation still answer', (t) => {
  const db = seeded();
  t.after(() => db.close());
  // A query that parses is untouched.
  assert.equal(runSearch(db, { q: 'outcome:failed' }).hits.length, 1);
  assert.equal(runSearch(db, { q: '-tool:Bash' }).hits.length, 2);
  assert.equal(runSearch(db, { q: '' }).hits.length, 3);
});

test('a rejected pipe keeps its fallback to events mode', (t) => {
  const db = seeded();
  t.after(() => db.close());
  for (const span of ['0m', `${'9'.repeat(400)}d`]) {
    const result = runSearch(db, { q: `failed | timechart count span=${span}` });
    assert.equal(result.mode, 'events');
    // `failed` still applies: 1 of the 3 seeded events is a failed call.
    assert.equal(result.total, 1, `span=${span} should still answer`);
    assert.equal(result.errors.length, 1);
  }
});

test('the parser reports the pipe errors separately from the rest', () => {
  const pipe = parseSearchQuery('failed | timechart count span=0m');
  assert.equal(pipe.pipe, null);
  assert.equal(pipe.pipeErrors.length, 1);
  assert.equal(pipe.errors.length, 1);
  const filter = parseSearchQuery('-outcome:fail');
  assert.equal(filter.pipeErrors.length, 0);
  assert.equal(filter.errors.length, 1);
});
