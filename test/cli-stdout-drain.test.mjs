import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';

const CLI = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));

function runCliPiped(args, home, mode = 'read') {
  return new Promise((resolve, reject) => {
    // A real reader close can race process.exit. Also exercise delivery deterministically.
    const inject = `process.stdout.write = () => {
      process.nextTick(() => process.stdout.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' })));
    };`;
    const flags = mode === 'inject' ? ['--import', 'data:text/javascript,' + encodeURIComponent(inject)] : [];
    const child = spawn(process.execPath, [...flags, CLI, ...args], {
      env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    if (mode === 'close') child.stdout.once('data', () => child.stdout.destroy());
    else child.stdout.on('data', (chunk) => outChunks.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 15_000);
    child.on('error', (error) => { clearTimeout(timeout); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timeout);
      if (timedOut) {
        reject(new Error(`CLI timed out: ${args.join(' ')}`));
        return;
      }
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });
}

test('CLI flushes piped stdout larger than 64 KiB before exiting for traces and export', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-stdout-drain-'));
  try {
    const store = openEvidenceStore(join(home, 'evidence.db'));
    let largeTraceId;
    const turnCount = 160;
    const largeCallCount = 6;
    try {
      const sessionId = 'rtp-0123456789abcdef0123456789abcdef';
      const baseMs = Date.parse('2026-12-10T10:00:00.000Z');

      // 160 turns produce ~95 KiB for `traces --limit 200 --json`.
      for (let i = 0; i < turnCount; i += 1) {
        const ts = new Date(baseMs + i * 1000).toISOString();
        const completed = new Date(baseMs + i * 1000 + 250).toISOString();
        store.recordExchange({
          event_type: 'model.exchange',
          session_id: sessionId,
          span_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          timestamp: ts,
          completed_at: completed,
          provider: 'anthropic',
          route: '/v1/messages',
          method: 'POST',
          request: {
            payload: {
              model: 'claude-sonnet-4-5',
              messages: [{ role: 'user', content: `Prompt ${i}: verify piped stdout flush across large responses` }],
            },
          },
          response: {
            status: 200,
            payload: {
              id: `msg_${i}`,
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-5',
              content: [{ type: 'text', text: `Reply ${i}` }],
              stop_reason: 'end_turn',
            },
          },
        });
      }

      // One large trace (> 90 KiB JSON / JSONL) for `export <id> --format json` and `export --dataset`.
      const largeSpan = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      const bigText = 'x'.repeat(18_000);
      const largeCalls = Array.from({ length: largeCallCount }, (_, idx) => ({
        type: 'tool_use',
        id: `call_large_${idx}`,
        name: 'Bash',
        input: { command: `echo ${bigText.slice(0, 15_000)}_${idx}` },
      }));
      store.recordExchange({
        event_type: 'model.exchange',
        session_id: sessionId,
        span_id: largeSpan,
        timestamp: new Date(baseMs + 500_000).toISOString(),
        completed_at: new Date(baseMs + 500_500).toISOString(),
        provider: 'anthropic',
        route: '/v1/messages',
        method: 'POST',
        request: {
          payload: {
            model: 'claude-sonnet-4-5',
            messages: [{ role: 'user', content: 'Run large export test' }],
          },
        },
        response: {
          status: 200,
          payload: {
            id: 'msg_large',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: largeCalls,
            stop_reason: 'tool_use',
          },
        },
      });
      largeTraceId = store.db.prepare(
        'SELECT turn_id FROM agent_exchanges WHERE id = ?',
      ).get(largeSpan).turn_id;
    } finally {
      store.close();
    }

    // Simulate a reader such as head that closes while a large export drains.
    for (const mode of ['close', 'inject']) {
      const early = await runCliPiped(['export', largeTraceId, '--format', 'json'], home, mode);
      assert.doesNotMatch(early.stderr, /EPIPE|Unhandled 'error' event/);
      assert.equal(early.code, 0, early.stderr);
    }

    const tracesRes = await runCliPiped(['traces', '--limit', '200', '--json'], home);
    assert.equal(tracesRes.code, 0, tracesRes.stderr);
    assert.ok(Buffer.byteLength(tracesRes.stdout, 'utf8') > 65_536, 'expected > 64 KiB traces JSON');
    const tracesParsed = JSON.parse(tracesRes.stdout);
    assert.equal(tracesParsed.total, turnCount + 1);
    assert.equal(tracesParsed.traces.length, turnCount + 1);

    const exportJsonRes = await runCliPiped(['export', largeTraceId, '--format', 'json'], home);
    assert.equal(exportJsonRes.code, 0, exportJsonRes.stderr);
    assert.ok(Buffer.byteLength(exportJsonRes.stdout, 'utf8') > 65_536, 'expected > 64 KiB export JSON');
    const exportParsed = JSON.parse(exportJsonRes.stdout);
    assert.equal(exportParsed.trace.id, largeTraceId);

    const datasetRes = await runCliPiped(['export', '--dataset', largeTraceId], home);
    assert.equal(datasetRes.code, 0, datasetRes.stderr);
    assert.ok(Buffer.byteLength(datasetRes.stdout, 'utf8') > 65_536, 'expected > 64 KiB dataset JSONL');
    const lines = datasetRes.stdout.trim().split('\n');
    assert.equal(lines.length, largeCallCount);
    for (const line of lines) {
      const rec = JSON.parse(line);
      assert.equal(rec.trace_id, largeTraceId);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
