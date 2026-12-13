import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks positional HashiCorp Vault login tokens in proxy and report', () => {
  const hvsCmd = 'vault login hvs.CAESIJ1234567890abcdef';
  assert.equal(redact(hvsCmd).text, 'vault login [REDACTED:secret]');
  assert.equal(redactSecrets(hvsCmd).text, 'vault login [REDACTED]');

  const legacyCmd = 'vault login -address https://vault.internal:8200 s.abcdef1234567890';
  assert.equal(redact(legacyCmd).text, 'vault login -address https://vault.internal:8200 [REDACTED:secret]');
  assert.equal(redactSecrets(legacyCmd).text, 'vault login -address https://vault.internal:8200 [REDACTED]');

  const shortTokenCmd = 'vault login hvs.shorttoken';
  assert.equal(redact(shortTokenCmd).text, 'vault login [REDACTED:secret]');
  assert.equal(redactSecrets(shortTokenCmd).text, 'vault login [REDACTED]');
});

test('redact preserves stdin marker, env var references, key=value params, and non-login vault subcommands', () => {
  const stdinCmd = 'vault login -';
  assert.equal(redact(stdinCmd).text, stdinCmd);
  assert.equal(redactSecrets(stdinCmd).text, stdinCmd);

  const envCmd = 'vault login $VAULT_TOKEN';
  assert.equal(redact(envCmd).text, envCmd);
  assert.equal(redactSecrets(envCmd).text, envCmd);

  const oidcCmd = 'vault login -method=userpass username=alice';
  assert.equal(redact(oidcCmd).text, oidcCmd);
  assert.equal(redactSecrets(oidcCmd).text, oidcCmd);

  const statusCmd = 'vault status -address=https://vault.internal:8200';
  assert.equal(redact(statusCmd).text, statusCmd);
  assert.equal(redactSecrets(statusCmd).text, statusCmd);
});
