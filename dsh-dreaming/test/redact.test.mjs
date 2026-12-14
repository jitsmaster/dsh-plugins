import test from 'node:test'
import assert from 'node:assert/strict'
import { redact } from '../redact.js'

test('private key blocks, bearer tokens and key=value credentials are redacted', () => {
  assert.equal(redact('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'), '[redacted]')
  assert.doesNotMatch(redact('Authorization: Bearer abcdef1234567890'), /abcdef1234567890/)
  assert.doesNotMatch(redact('password=hunter2 and more'), /hunter2/)
  assert.doesNotMatch(redact('{"api_key": "s3cr3t-value"}'), /s3cr3t-value/)
  assert.doesNotMatch(redact('AZURE_DEVOPS_PAT=abcdefghij'), /abcdefghij/)
})

test('well-known key prefixes and long opaque tokens are redacted', () => {
  assert.doesNotMatch(redact('use ghp_abcdefghijklmnop1234 now'), /ghp_abcdefghijklmnop1234/)
  assert.doesNotMatch(redact('token ' + 'A1b2'.repeat(10)), /A1b2A1b2A1b2A1b2A1b2/)
})

test('ordinary text and non-strings survive', () => {
  const t = 'Always use pnpm for the workspace and run node --test before committing.'
  assert.equal(redact(t), t)
  assert.equal(redact(undefined), '')
  assert.equal(redact(42), '42')
})
