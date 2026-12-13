// A tool that writes a file of its own leaves no `>` for the redirect rule to
// see, and the program set puts it among the readers. `sort -o out.txt in.txt`
// replaced out.txt while the trace called the call a read, so a dashboard
// pairing the call with the file it changed showed no relationship at all.
//
//   sort -o out.txt in.txt        read    (it writes out.txt)
//   sort --output=out.txt in.txt  read
//   yq -i .a=1 f.yaml             read
//   gawk -i inplace '{print}' f   read
//
// The read-only forms must stay read: `sort` without an output file, `yq`
// without `-i`, and awk, whose `-i` is gawk's alone.

import assert from 'node:assert/strict';
import test from 'node:test';

import { shellCategory } from './call-category.mjs';

test('sort writing a file of its own is an edit', () => {
  for (const command of ['sort -o out.txt in.txt', 'sort -oout.txt in.txt', 'sort --output=out.txt in.txt', 'sort --output out.txt in.txt']) {
    assert.equal(shellCategory(command), 'edit', command);
  }
});

test('sort bundled output flag is still found', () => {
  // `-uo out.txt` is `-u -o out.txt`, one bundle.
  assert.equal(shellCategory('sort -uo out.txt in.txt'), 'edit');
});

test('sort that only reads stays a read', () => {
  assert.equal(shellCategory('sort in.txt'), 'read');
  assert.equal(shellCategory('sort -n in.txt'), 'read');
  assert.equal(shellCategory('sort -r in.txt'), 'read');
});

test('yq editing in place is an edit', () => {
  assert.equal(shellCategory('yq -i .a=1 f.yaml'), 'edit');
  assert.equal(shellCategory('yq --inplace .a=1 f.yaml'), 'edit');
  // `-i` bundled with another short flag.
  assert.equal(shellCategory('yq -ir .a=1 f.yaml'), 'edit');
});

test('yq that only reads stays a read', () => {
  assert.equal(shellCategory('yq .a f.yaml'), 'read');
  assert.equal(shellCategory('yq -r .a f.yaml'), 'read');
});

test('gawk editing in place is an edit, and plain awk is not', () => {
  assert.equal(shellCategory("gawk -i inplace '{print}' f"), 'edit');
  assert.equal(shellCategory("gawk '{print}' f"), 'read');
  // awk's `-i` is not gawk's in-place include, so it must not become an edit.
  assert.equal(shellCategory("awk -i inplace '{print}' f"), 'read');
});

test('the other in-place editors are unchanged', () => {
  assert.equal(shellCategory('sed -i s/a/b/ f'), 'edit');
  assert.equal(shellCategory('sed s/a/b/ f'), 'read');
  assert.equal(shellCategory('perl -pi -e s/a/b/ f'), 'edit');
});
