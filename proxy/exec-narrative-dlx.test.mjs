// `yarn dlx` and `pnpm exec` fetched a package and ran its binary, and the
// trace said a package script ran.
//
// The package-manager branch of describeCommand only special-cased npm's short
// forms, so every other verb fell through to the generic sentence:
//
//   yarn dlx vitest        "ran the dlx script"    (vitest ran)
//   pnpm dlx create-vite   "ran the dlx script"    (create-vite ran)
//   pnpm exec tsc --noEmit "ran the exec script"   (tsc ran)
//   yarn exec vitest       "ran the exec script"
//   npm x vitest           "ran vitest (via npm exec)"   <- already right
//
// The word after `dlx` / `exec` / `x` is a program, not a script from
// package.json. Saying "ran the dlx script" is a sentence about something that
// never ran, which is worse than saying nothing.

import assert from 'node:assert/strict';
import test from 'node:test';

import { describeCommand } from './exec-narrative.mjs';

test('dlx and exec name the binary they run', () => {
  assert.equal(describeCommand('yarn dlx vitest'), 'ran vitest (via yarn dlx)');
  assert.equal(describeCommand('pnpm dlx create-vite'), 'ran create-vite (via pnpm dlx)');
  assert.equal(describeCommand('pnpm exec tsc --noEmit'), 'ran tsc (via pnpm exec)');
  assert.equal(describeCommand('yarn exec vitest'), 'ran vitest (via yarn exec)');
  assert.equal(describeCommand('npm x vitest'), 'ran vitest (via npm x)');
  assert.equal(describeCommand('npm exec vitest'), 'ran vitest (via npm exec)');
});

test('a dlx or exec with nothing after it says nothing', () => {
  assert.equal(describeCommand('yarn dlx'), null);
  assert.equal(describeCommand('pnpm exec'), null);
});

test('a real package script is still a script', () => {
  for (const [command, sentence] of [
    ['yarn build', 'ran the build script'],
    ['npm run build', 'ran the build script'],
    ['pnpm dev', 'ran the dev script'],
    ['pnpm start', 'ran the start script'],
    ['npm run lint', 'ran the lint script'],
  ]) {
    assert.equal(describeCommand(command), sentence, command);
  }
});
