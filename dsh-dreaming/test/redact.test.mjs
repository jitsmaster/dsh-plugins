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

test('URL credentials: scheme, user and host are kept, the password is redacted', () => {
  assert.equal(redact('clone https://alice:pw0rd@git.example.com/org/repo.git now'), 'clone https://alice:[redacted]@git.example.com/org/repo.git now')
  assert.equal(redact('postgres://svc:p@ss:w0rd@db.local:5432/app'), 'postgres://svc:[redacted]@db.local:5432/app')
  assert.equal(redact('see https://example.com:8080/a@b and http://host/x'), 'see https://example.com:8080/a@b and http://host/x')
})

test('long flags --password/--token/--secret/--api-key redact their value', () => {
  for (const f of ['--password', '--token', '--secret', '--api-key']) {
    assert.doesNotMatch(redact(`cli ${f} hunter2xyz --verbose`), /hunter2xyz/, f)
    assert.match(redact(`cli ${f} hunter2xyz --verbose`), /--verbose/, f)
    assert.doesNotMatch(redact(`cli ${f}=hunter2xyz`), /hunter2xyz/, f)
    assert.doesNotMatch(redact(`cli ${f} "hunter2 xyz" end`), /hunter2|xyz/, f)
  }
  assert.equal(redact('run --token --verbose now'), 'run --token --verbose now')
  assert.equal(redact('use -p 8080 and --password-file f.txt'), 'use -p 8080 and --password-file f.txt')
})

test('curl -u user:pw and --user user:pw are redacted; -u without a pair is not', () => {
  assert.doesNotMatch(redact('curl -u admin:s3cretpw https://h/x'), /s3cretpw/)
  assert.match(redact('curl -u admin:s3cretpw https://h/x'), /https:\/\/h\/x/)
  assert.doesNotMatch(redact('curl -u "admin:s3cret pw" https://h'), /s3cret|pw"/)
  assert.doesNotMatch(redact('curl --user admin:s3cretpw https://h'), /s3cretpw/)
  assert.equal(redact('git push -u origin main'), 'git push -u origin main')
})

test('"password is X", "secret is X", "token is X" are redacted', () => {
  assert.equal(redact('the password is hunter2.'), 'the password is [redacted]')
  assert.doesNotMatch(redact('My Secret is "open sesame" ok'), /sesame/)
  assert.doesNotMatch(redact('the token is abc123def'), /abc123def/)
})

test('JWTs are redacted', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.SflKxwRJSMeKKF2QT4fw'
  assert.equal(redact(`auth ${jwt} end`), 'auth [redacted] end')
  assert.equal(redact('x eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0. y'), 'x [redacted] y')
})

test('normal sentences about passwords and tokens are left intact', () => {
  for (const t of ['Fix the password reset page.', 'a token of appreciation', 'the secret sauce of the build', 'tokens are cheap', 'We rotate the password monthly.', 'visit https://example.com/docs?x=1']) {
    assert.equal(redact(t), t)
  }
})

test('ordinary text and non-strings survive', () => {
  const t = 'Always use pnpm for the workspace and run node --test before committing.'
  assert.equal(redact(t), t)
  assert.equal(redact(undefined), '')
  assert.equal(redact(42), '42')
})
