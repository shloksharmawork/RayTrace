import assert from 'node:assert/strict';
import test from 'node:test';

import { createRedactor } from './redact.mjs';
import { redactSecrets } from '../src/report.mjs';

// Test values are assembled at runtime from obviously fake parts, so this file
// never contains a string a secret scanner would mistake for a credential.
const PW = ['S3cr3t', 'P4ssw0rd', '!'].join('');

const proxy = (text) => createRedactor({}).redact(text).text;
const report = (text) => redactSecrets(text).text;

// `-p` means a password in some programs and something else in others. A glued
// value is only a secret where the program says so, and the program has to
// claim the flag.

const PASSWORD_P = [
  ['mongosh', `mongosh -u admin -p${PW} --host db`],
  ['mongo', `mongo -u admin -p${PW} app`],
  ['mongodump', `mongodump -u admin -p${PW} --out dump`],
  ['mongorestore', `mongorestore -u admin -p${PW} dump`],
  ['mongoexport', `mongoexport -u admin -p${PW} --collection c`],
  ['mongoimport', `mongoimport -u admin -p${PW} --collection c`],
  ['mysql', `mysql -u root -p${PW} app`],
  ['mysqladmin', `mysqladmin -u root -p${PW} ping`],
  ['sshpass', `sshpass -p${PW} ssh host`],
];

for (const [program, command] of PASSWORD_P) {
  test(`${program} -pSECRET is masked in both redactors`, () => {
    assert.equal(proxy(command).includes(PW), false, `proxy leaked ${program}`);
    assert.equal(report(command).includes(PW), false, `report leaked ${program}`);
  });
}

// Review: `psql`, `pg_dump`, `pg_restore`, `pg_isready` and `redis-cli` never
// take a password with `-p` -- it is always the port -- so they get no row.

const PORT_P = [
  ['psql, spaced', 'psql -p 5432 -d app'],
  ['psql, glued', 'psql -p5432 -d app'],
  ['psql, a socket directory', 'psql -p/var/run/postgresql -d app'],
  ['psql, with a password value where a port goes', `psql -U postgres -p${PW} -d app`],
  ['redis-cli, spaced', 'redis-cli -p 6379 ping'],
  ['redis-cli, glued', 'redis-cli -p6379 ping'],
  ['pg_dump', 'pg_dump -p 5432 app'],
];

for (const [label, command] of PORT_P) {
  test(`${label} is left readable`, () => {
    assert.equal(proxy(command), command);
    assert.equal(report(command), command);
  });
}

// Review: widening `PASSWORD_FLAG_CONTEXT` switched both `-p` patterns on for
// any text that merely mentioned one of these programs, so ordinary commands
// lost their arguments. These are the exact four from the review.

const REVIEW_COMMANDS = [
  'docker run -d -p 27017:27017 mongo',
  'mkdir -p src/db/mongo',
  'mkdir -p src/components && psql -c "select 1"',
  'docker run -p8080:8080 redis-cli ping',
];

for (const command of REVIEW_COMMANDS) {
  test(`an ordinary command mentioning a program is untouched: ${command}`, () => {
    assert.equal(proxy(command), command);
    assert.equal(report(command), command);
  });
}

test('a path is not a secret', () => {
  for (const command of ['mkdir -p/workspace/demo', 'git add -psrc/components', 'gcc -pthreads -O2 main.c']) {
    assert.equal(proxy(command), command);
    assert.equal(report(command), command);
  }
});

test('a widened program keeps the flag readable and the rest of the command intact', () => {
  const res = createRedactor({}).redact(`mongosh -u admin -p${PW} --host db`);
  assert.match(res.text, /^mongosh -u admin -p\[REDACTED:secret\] --host db$/);
  assert.equal(res.count, 1);
});

test('the report gets its -p handling from the per-command scanner, not a context word', () => {
  // The report calls redactCommandSecrets(), which knows which program owns the
  // flag. That is why `mongosh` masks and `mkdir -p src/db/mongo` does not, with
  // no context pattern to widen.
  const text = 'mongosh -p' + PW + ' && mkdir -p src/db/mongo';
  const out = redactSecrets(text).text;
  assert.equal(out.includes(PW), false);
  assert.match(out, /mkdir -p src\/db\/mongo$/);
});
