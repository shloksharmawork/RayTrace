// `>|` is the noclobber override. With `set -o noclobber`, `>` refuses to
// overwrite an existing file and `>|` is how a command says it means it. It is
// the same redirect as `>`, one more character.
//
// The clause splitter read the `|` as a pipe, so the clause ended before the
// target and the `>` was left looking like an argument. The install claim was
// then built from the wrong words, and a `>` became a package name:
//
//   npm install >| log.txt       install  [">"]           (a bulk install)
//   yarn add lodash >| log.txt   install  ["lodash", ">"]  (one package)
//   pip install requests >| log  install  ["requests", ">"]
//
// An install that names `>` as a package is a claim a reviewer cannot act on,
// and it hides the fact that the call installed everything in the manifest.

import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyCommandActions } from './build-install-claims.mjs';

const only = (command) => {
  const actions = classifyCommandActions(command);
  assert.equal(actions.length, 1, `${command}: ${JSON.stringify(actions)}`);
  return actions[0];
};

test('a >| redirect is not read as a package name', () => {
  const npm = only('npm install >| log.txt');
  assert.deepEqual(npm.packages, []);
  assert.equal(npm.isBulk, true);

  const yarn = only('yarn add lodash >| log.txt');
  assert.deepEqual(yarn.packages, ['lodash']);

  const pip = only('pip install requests >| log.txt');
  assert.deepEqual(pip.packages, ['requests']);
});

test('a >| redirect with no space is the same redirect', () => {
  assert.deepEqual(only('npm install >|log.txt').packages, []);
  assert.deepEqual(only('npm install >|log.txt').isBulk, true);
});

test('the plain redirects are unchanged', () => {
  assert.deepEqual(only('npm install > log.txt').packages, []);
  assert.equal(only('npm install > log.txt').isBulk, true);
  assert.deepEqual(only('npm install >> log.txt').packages, []);
  assert.deepEqual(only('npm install 2> log.txt').packages, []);
  assert.deepEqual(only('npm install 2>&1').packages, []);
});

test('a real pipe still splits the clause', () => {
  // The `|` in `>|` is the operator; a lone `|` is still a pipe, and the
  // install on its left is still the bulk install it is.
  const piped = only('npm install | tee log.txt');
  assert.deepEqual(piped.packages, []);
  assert.equal(piped.isBulk, true);
});

test('a named package still reaches the claim', () => {
  assert.deepEqual(only('npm install lodash').packages, ['lodash']);
  assert.deepEqual(only('npm install -D typescript').packages, ['typescript']);
});
