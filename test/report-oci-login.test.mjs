import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('masks -p password on helm, oras, skopeo, and crane login while leaving non-login commands readable', () => {
  for (const [cmd, secret] of [
    ['helm registry login ghcr.io -u bot -p myhelmsecret99', 'myhelmsecret99'],
    ['oras login ghcr.io -u bot -p myorassecret99', 'myorassecret99'],
    ['skopeo login quay.io -u bot -p myskopeosecret99', 'myskopeosecret99'],
    ['crane auth login gcr.io -u bot -p mycranesecret99', 'mycranesecret99'],
  ]) {
    const proxyOut = redact(cmd).text;
    assert.ok(!proxyOut.includes(secret), `proxy redact leaked ${secret} in ${cmd}`);
    const reportOut = redactSecrets(cmd).text;
    assert.ok(!reportOut.includes(secret), `report redact leaked ${secret} in ${cmd}`);
  }

  // Non-login `-p` flags (e.g. `helm template -p ...` or `helm status`) stay readable.
  const benign = 'helm install myrelease ./chart -p 8080';
  assert.equal(redact(benign).text, benign);
  assert.equal(redactSecrets(benign).text, benign);
});
