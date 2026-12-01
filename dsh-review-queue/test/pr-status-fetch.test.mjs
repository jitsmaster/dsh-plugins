import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchPrInfo } from '../pr-status.js'

const PAT = 'sekrit-pat-123'
const ok = (body) => ({ ok: true, status: 200, json: async () => body })
const PR = { status: 'active', createdBy: { id: 'me' }, repository: { id: 'repo-guid', project: { id: 'proj-guid' } }, reviewers: [] }
const env = { AZURE_DEVOPS_EXT_PAT: PAT }

test('reads the PR then its threads with Basic auth, redirect error, https dev.azure.com only', async () => {
  const calls = []
  const fetchImpl = async (url, opts) => { calls.push([String(url), opts]); return calls.length === 1 ? ok(PR) : ok({ value: [{ id: 1 }] }) }
  const r = await fetchPrInfo('6863', { env, fetchImpl })
  assert.deepEqual(r.threads, [{ id: 1 }]); assert.equal(r.selfId, 'me')
  assert.match(calls[0][0], /^https:\/\/dev\.azure\.com\/ingeniuxdev\/_apis\/git\/pullrequests\/6863/)
  assert.match(calls[1][0], /\/proj-guid\/_apis\/git\/repositories\/repo-guid\/pullrequests\/6863\/threads/)
  assert.equal(calls[0][1].redirect, 'error')
  assert.equal(calls[0][1].headers.Authorization, 'Basic ' + Buffer.from(':' + PAT).toString('base64'))
})

test('no PAT, bad PR id, 404 and completed PR', async () => {
  assert.equal(await fetchPrInfo('1', { env: {}, fetchImpl: async () => { throw new Error('no call') } }), undefined)
  assert.equal(await fetchPrInfo('1; drop', { env, fetchImpl: async () => { throw new Error('no call') } }), undefined)
  assert.deepEqual(await fetchPrInfo('1', { env, fetchImpl: async () => ({ ok: false, status: 404 }) }), { missing: true })
  assert.deepEqual(await fetchPrInfo('1', { env, fetchImpl: async () => ok({ ...PR, status: 'completed' }) }), { missing: true })
})

test('a repository or project id that is not a safe segment is refused (the PAT must not follow a crafted URL)', async () => {
  let n = 0
  const fetchImpl = async () => { n++; return ok({ ...PR, repository: { id: '../x', project: { id: 'p' } } }) }
  assert.equal(await fetchPrInfo('1', { env, fetchImpl }), undefined); assert.equal(n, 1)
})

test('errors are scrubbed of the PAT and its base64 before logging', async () => {
  const logs = []
  const b64 = Buffer.from(':' + PAT).toString('base64')
  const fetchImpl = async () => { throw new Error('boom ' + PAT + ' ' + b64) }
  assert.equal(await fetchPrInfo('1', { env, fetchImpl, log: (l) => logs.push(l) }), undefined)
  assert.ok(logs.length && logs.every((l) => !l.includes(PAT) && !l.includes(b64)))
})
