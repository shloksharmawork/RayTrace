import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exchangesFromTranscript } from '../proxy/claude-code-adapter.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { completionFailed } from '../dashboard/app/trace-utils.ts';

const SID = '22222222-2222-2222-2222-222222222222';
const at = (s) => `2026-12-13T09:10:${String(s).padStart(2, '0')}.000Z`;
const lines = (stopReason, content = [{ type: 'text', text: 'Git branches are' }]) => [
  { type: 'user', sessionId: SID, timestamp: at(0), message: { role: 'user', content: 'Explain git branches' } },
  { type: 'assistant', sessionId: SID, timestamp: at(1), requestId: 'req_1',
    message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-5', content, stop_reason: stopReason, usage: { input_tokens: 10, output_tokens: 48 } } },
];
const statusOf = (stopReason, content) => exchangesFromTranscript(lines(stopReason, content), { final: true })[0].response.payload.status;

test('a transcript response is recorded with the status its stop reason means, as the proxy records it', () => {
  assert.equal(statusOf('end_turn'), 'completed');
  assert.equal(statusOf('stop_sequence'), 'completed');
  assert.equal(statusOf('tool_use', [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]), 'completed');
  assert.equal(statusOf(null), 'completed');
  assert.equal(statusOf('max_tokens'), 'incomplete');
  assert.equal(statusOf('pause_turn'), 'incomplete');
  assert.equal(statusOf('refusal'), 'failed');
});

test('a Claude Code answer cut off at max_tokens shows as an incomplete round trip, like a proxied one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-stop-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  try {
    for (const row of exchangesFromTranscript(lines('max_tokens'), { final: true })) store.recordExchange(row);
    const [trace] = await readTraces(store, { includeHistory: true, evidence: false });
    const done = trace.events.filter((e) => e.title.startsWith('Exchange complete'));
    assert.equal(done.length, 1);
    assert.equal(JSON.parse(done[0].raw).response_status, 'incomplete');
    assert.equal(completionFailed(done[0]), true);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a Claude Code API error message (isApiErrorMessage) is recorded as failed, not completed', () => {
  const rows = exchangesFromTranscript([
    { type: 'user', sessionId: SID, timestamp: at(0), message: { role: 'user', content: 'Run tests' } },
    {
      type: 'assistant',
      sessionId: SID,
      timestamp: at(1),
      requestId: 'req_err',
      isApiErrorMessage: true,
      message: { id: 'msg_err', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'API Error: 429 rate limit' }], stop_reason: null },
    },
  ], { final: true });
  assert.equal(rows[0].response.payload.status, 'failed');
});
