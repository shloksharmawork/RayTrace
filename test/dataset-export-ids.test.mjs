import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDatasetRecords } from '../src/dataset-export.mjs';

test('dataset export extracts tool_args for tool_use_id and nested function.arguments tool_call shapes', () => {
  const trace = {
    id: 'trace-ds-ids',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    events: [
      {
        title: 'Tool call: Bash',
        exchange_id: 'ex-1',
        raw: JSON.stringify({ type: 'tool_use', tool_use_id: 'tu-1', name: 'Bash', input: { command: 'npm test' } }),
      },
      {
        title: 'Tool call: Bash',
        exchange_id: 'ex-2',
        raw: JSON.stringify({ type: 'tool_call', tool_call_id: 'tc-2', function: { name: 'Bash', arguments: '{"command":"pytest -q"}' } }),
      },
    ],
    callVerifications: [
      { call_id: 'tu-1', exchange_id: 'ex-1', name: 'Bash', kind: 'command', status: 'completed', exit_code: 0, verified: true },
      { call_id: 'tc-2', exchange_id: 'ex-2', name: 'Bash', kind: 'command', status: 'completed', exit_code: 0, verified: true },
    ],
  };

  const records = buildDatasetRecords(trace);
  assert.equal(records.length, 2);
  assert.deepEqual(records[0].call.arguments, { command: 'npm test' });
  assert.deepEqual(records[1].call.arguments, { command: 'pytest -q' });
});
