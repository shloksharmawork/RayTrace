import test from 'node:test';
import assert from 'node:assert/strict';

test('optional signature failures do not hide search results', async () => {
  const { optionalSignatures } = await import('../dashboard/app/search-state.ts');
  const result = { total: 1 };
  for (const request of [
    () => Promise.reject(new Error('offline')),
    () => Promise.resolve(new Response('unavailable', { status: 503 })),
    () => Promise.resolve(new Response('invalid JSON', { status: 200 })),
  ]) {
    const [search, signatures] = await Promise.all([Promise.resolve(result), optionalSignatures(request())]);
    assert.equal(search, result);
    assert.equal(signatures, null);
  }
  assert.deepEqual(await optionalSignatures(Promise.resolve(Response.json({ signatures: ['ok'] }))), { signatures: ['ok'] });
  const aborted = new DOMException('Aborted', 'AbortError');
  await assert.rejects(optionalSignatures(Promise.reject(aborted)), { name: 'AbortError' });
});
import { readFileSync } from 'node:fs';

test('RT-BUG-016: SearchView keeps selected range and resets offset when clearing custom zoom', async () => {
  const {
    createSearchState,
    applySubmittedQuery,
    syncExternalQuery,
    selectTimeRange,
    zoomToBucket,
    clearCustomRange,
  } = await import('../dashboard/app/search-state.ts');

  // 1. Selecting 30d or zooming into a histogram bucket must survive query/facet/cluster submissions.
  let state = createSearchState('');
  state = selectTimeRange(state, '30d');
  state = applySubmittedQuery(state, 'outcome:failed');
  assert.equal(state.range, '30d');
  assert.equal(state.query, 'outcome:failed');
  assert.equal(state.offset, 0);

  // Histogram zoom + facet filter + external navigation preserves zoomed window.
  state = zoomToBucket({ ...state, offset: 100 }, 1_700_000_000_000, 86_400_000);
  assert.equal(state.range, 'custom');
  assert.deepEqual(state.custom, { from: 1_700_000_000_000, to: 1_700_086_399_999 });
  assert.equal(state.offset, 0);

  state = applySubmittedQuery(state, 'outcome:failed tool:Bash');
  assert.equal(state.range, 'custom');
  assert.deepEqual(state.custom, { from: 1_700_000_000_000, to: 1_700_086_399_999 });

  state = syncExternalQuery(state, 'exit:127');
  assert.equal(state.range, 'custom');
  assert.equal(state.query, 'exit:127');
  assert.equal(state.offset, 0);

  // 2. Clearing the custom window chip from page 2+ must reset offset to 0.
  state = { ...state, offset: 50 };
  state = clearCustomRange(state);
  assert.equal(state.range, '7d');
  assert.equal(state.custom, null);
  assert.equal(state.offset, 0);

  // 3. Dashboard must not remount SearchView via key={place.q}.
  const dashboardSource = readFileSync(new URL('../dashboard/app/dashboard.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(dashboardSource, /<SearchView\s+key=\{place\.q\}/);

  const searchViewSource = readFileSync(new URL('../dashboard/app/search-view.tsx', import.meta.url), 'utf8');
  assert.match(searchViewSource, /clearCustomRange/);
  assert.match(searchViewSource, /AbortController/);
});

test('whole-day buckets retain their UTC date west of Greenwich', async () => {
  const { bucketLabel } = await import('../dashboard/app/search-state.ts');
  const previous = process.env.TZ;
  try {
    process.env.TZ = 'America/Los_Angeles';
    const start = Date.UTC(2026, 11, 8);
    const date = new Date(start).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
    for (const days of [1, 7]) assert.equal(bucketLabel(start, days * 86_400_000), date + ' UTC');
    assert.notEqual(bucketLabel(start, 3_600_000), bucketLabel(start + 3_600_000, 3_600_000));
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('SearchView withFilter strips field aliases and bare failed tokens while keeping pipes', async () => {
  const { withFilter, bucketLabel } = await import('../dashboard/app/search-state.ts');

  assert.equal(withFilter('exit:127', 'exit_code', '1'), 'exit_code:1');
  assert.equal(withFilter('http:>=400 model:gpt-5', 'http_status', '500'), 'model:gpt-5 http_status:500');
  assert.equal(withFilter('status:failed', 'outcome', 'ok'), 'outcome:ok');
  assert.equal(withFilter('sig:abc123 tool:Bash', 'signature', 'xyz'), 'tool:Bash signature:xyz');
  assert.equal(withFilter('failed tool:Bash', 'outcome', 'ok'), 'tool:Bash outcome:ok');
  assert.equal(withFilter('-failed tool:Bash', 'outcome', 'ok'), 'tool:Bash outcome:ok');
  assert.equal(withFilter('-failure -status:ok model:gpt-5', 'outcome', 'failed'), 'model:gpt-5 outcome:failed');
  assert.equal(withFilter('exit:127 | stats count by tool', 'exit_code', '1'), 'exit_code:1 | stats count by tool');
  assert.equal(withFilter('outcome:failed', 'status', 'ok'), 'status:ok');
  assert.equal(withFilter('failed tool:Bash', 'status', 'ok'), 'tool:Bash status:ok');
  assert.equal(withFilter('exit_code:1', 'exit', '0'), 'exit:0');
  assert.equal(withFilter('http_status:500', 'http', '200'), 'http:200');
  assert.equal(withFilter('signature:abc', 'sig', 'xyz'), 'sig:xyz');

  const t1 = Date.UTC(2026, 11, 10, 9, 0);
  const t2 = Date.UTC(2026, 11, 10, 15, 0);
  assert.notEqual(bucketLabel(t1, 3_600_000), bucketLabel(t2, 3_600_000));

  const searchViewSource = readFileSync(new URL('../dashboard/app/search-view.tsx', import.meta.url), 'utf8');
  assert.match(searchViewSource, /result\.spanMs\s*\?\?/);
  assert.match(searchViewSource, /result\.agg === 'avg_duration' && row\.value == null/);
});

test('SearchView withFilter preserves quoted phrases verbatim when replacing outcome filters', async () => {
  const { withFilter } = await import('../dashboard/app/search-state.ts');
  const phrases = [
    '"npm failed again"',
    '"npm  failed  again"',
    '"npm failure again"',
    '"npm -failed -failure again"',
    '"say status:failed outcome:failed please"',
    '"failed" -"failure"',
  ];
  for (const phrase of phrases) {
    assert.equal(withFilter(phrase, 'outcome', 'ok'), `${phrase} outcome:ok`);
    assert.equal(
      withFilter(`status:failed ${phrase} -outcome:"failed" FAILED -failure`, 'outcome', 'ok'),
      `${phrase} outcome:ok`,
    );
  }
});

test('SearchView withFilter distinguishes quoted field-shaped text from actual aliases', async () => {
  const { withFilter } = await import('../dashboard/app/search-state.ts');
  for (const [field, alias, value] of [
    ['outcome', 'status', 'ok'],
    ['exit_code', 'exit', '1'],
    ['http_status', 'http', '500'],
    ['signature', 'sig', 'new signature'],
    ['tool', 'tool', 'Read File'],
  ]) {
    const phrase = `"keep  ${alias}:old  ${field}:old"`;
    const quotedValue = /\s/.test(value) ? `"${value}"` : value;
    assert.equal(
      withFilter(`${phrase} -${alias.toUpperCase()}:"old value" ${field}:old model:"Local  Model"`, field, value),
      `${phrase} model:"Local  Model" ${field}:${quotedValue}`,
    );
  }
});

test('SearchView withFilter preserves quoted pipes and leaves aggregation text untouched', async () => {
  const { withFilter } = await import('../dashboard/app/search-state.ts');
  assert.equal(
    withFilter('  "npm  failed | status:failed"  status:failed | stats  count by tool', 'outcome', 'ok'),
    '"npm  failed | status:failed" outcome:ok | stats  count by tool',
  );
  assert.equal(
    withFilter('file:"a | b.js" tool:Bash | timechart count by outcome span=1h', 'tool', 'Read File'),
    'file:"a | b.js" tool:"Read File" | timechart count by outcome span=1h',
  );
  assert.equal(withFilter('', 'outcome', 'ok'), 'outcome:ok');
});

test('SearchView facet output retains the backend phrase and replaces only real filters', async () => {
  const { withFilter } = await import('../dashboard/app/search-state.ts');
  const { parseSearchQuery } = await import('../proxy/search.mjs');
  const query = '"npm  failed  again" "keep status:failed here" -status:failed failed | stats count by tool';
  const before = parseSearchQuery(query);
  const after = parseSearchQuery(withFilter(query, 'outcome', 'ok'));
  assert.deepEqual(after.text, before.text);
  assert.deepEqual(after.filters, [{ field: 'outcome', value: 'ok', negated: false }]);
  assert.deepEqual(after.pipe, before.pipe);
  assert.deepEqual(after.errors, []);
});

test('histogram zoom stays inside the window used to count the displayed bucket', async () => {
  const { createSearchState, zoomToBucket } = await import('../dashboard/app/search-state.ts');
  const state = createSearchState('kind:call');
  const bounds = { from: 15, to: 125 };
  assert.deepEqual(zoomToBucket(state, 0, 60, bounds).custom, { from: 15, to: 59 });
  assert.deepEqual(zoomToBucket(state, 60, 60, bounds).custom, { from: 60, to: 119 });
  assert.deepEqual(zoomToBucket(state, 120, 60, bounds).custom, { from: 120, to: 125 });
  assert.deepEqual(zoomToBucket(state, 0, 60, { from: null, to: null }).custom, { from: 0, to: 59 });
});

test('search chart positions retain gaps between nonempty time buckets', async () => {
  const { bucketCoordinates } = await import('../dashboard/app/search-state.ts');
  const day = 86_400_000;
  const first = Date.UTC(2026, 11, 7);
  const { slot, centers } = bucketCoordinates([first, first + day, first + 5 * day], day, 600);
  assert.equal(slot, 100);
  assert.deepEqual(centers, [50, 150, 550]);
  assert.deepEqual(bucketCoordinates([first], day, 600), { slot: 600, centers: [300] });
  assert.deepEqual(bucketCoordinates([], day, 600), { slot: 600, centers: [] });
});
