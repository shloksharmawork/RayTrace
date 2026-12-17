import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateCallFileViolations, parseFilePolicy } from '../src/file-policy.mjs';

test('evaluateCallFileViolations catches extensionless operands of rm, cat, tee, and touch after cd', () => {
  const filePolicy = parseFilePolicy(`
rules:
  - pattern: "secrets/**"
    operations: [read, delete, write]
    action: deny
`);
  for (const [command, expected] of [
    ['rm secrets/key', ['deny:delete']],
    ['cd secrets && rm key', ['deny:delete']],
    ['cd secrets && cat token', ['deny:read']],
    ['cd secrets && touch secret', ['deny:write']],
    ['cd secrets && echo hi | tee notes', ['deny:write']],
  ]) {
    const actual = evaluateCallFileViolations({
      command,
      filePolicy,
      workspaceRoot: '/workspace',
      cwd: '/workspace',
    }).map((v) => `${v.action}:${v.operation}`);
    assert.deepEqual(actual, expected, command);
  }
});
