import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceMarkdown } from '../src/export.mjs';
import { formatTraceHtml } from '../src/export-html.mjs';

test('Markdown and HTML exports include deduplicated file policy violations', () => {
  const trace = {
    id: 'turn-file-policy-1',
    title: 'Inspect credentials',
    status: 'completed',
    model: 'gpt-5',
    provider: 'openai',
    startedAt: '2026-12-12T00:00:00.000Z',
    endedAt: '2026-12-12T00:00:05.000Z',
    events: [],
    callVerifications: [
      {
        call_id: 'c1',
        name: 'Read',
        status: 'completed',
        verified: true,
        file_violations: [
          { action: 'deny', path: '~/.ssh/id_rsa', canonical_path: '/home/node/.ssh/id_rsa', rule: '~/.ssh/**', reason: 'SSH keys are denied' },
          { action: 'warn', path: '.env', canonical_path: '/workspace/.env', rule: '**/.env*', reason: 'Environment files can hold secrets' },
        ],
      },
      {
        call_id: 'c2',
        name: 'Read',
        status: 'completed',
        verified: true,
        file_violations: [
          { action: 'deny', path: '~/.ssh/id_rsa', canonical_path: '/home/node/.ssh/id_rsa', rule: '~/.ssh/**', reason: 'SSH keys are denied' },
        ],
      },
    ],
  };

  const md = formatTraceMarkdown(trace);
  assert.match(md, /## File policy/);
  assert.match(md, /\/home\/node\/\.ssh\/id_rsa.*denied by file policy/);
  assert.match(md, /\/workspace\/\.env.*file policy warning/);
  assert.equal(md.match(/\/home\/node\/\.ssh\/id_rsa/g)?.length, 1);

  const html = formatTraceHtml(trace);
  assert.match(html, /<h2>File policy<\/h2>/);
  assert.match(html, /denied by file policy/);
  assert.match(html, /file policy warning/);
});
