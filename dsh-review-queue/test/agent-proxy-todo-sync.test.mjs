// A todo sent or confirmed in hub mode must reach the hub after the hub has this app's current workspaces: right after an app start the registry
// fills a few seconds after the first report ("workspaces reported: 0"), and the hub looks the workspace up when the action arrives (unknown-workspace).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startFakeHub, startProxy } from './agent-proxy-helpers.mjs'

for (const path of ['/v1/todo', '/v1/todo-confirm']) {
  test(path + ': the hub has the app\'s workspaces before it gets the action', async (t) => {
    const hub = await startFakeHub(t)
    const events = []
    hub.respond = (rec) => { events.push('hub ' + rec.url); return [200, { ok: true }] }
    const api = await startProxy(t, { hub, refreshWorkspaces: async () => { events.push('refresh') } })
    const res = await api.post(path, { id: 'i1', text: 'x', workspaceId: 'w1' })
    assert.equal(res.status, 200)
    assert.deepEqual(events, ['refresh', 'hub /review-queue' + path])
  })
}

test('a refresh that never answers does not hold a todo back', async (t) => {
  const hub = await startFakeHub(t)
  hub.respond = () => [200, { ok: true }]
  const api = await startProxy(t, { hub, refreshWorkspaces: () => new Promise(() => {}), workspaceSyncMs: 40 })
  assert.equal((await api.post('/v1/todo', { text: 'x' })).status, 200)
})

test('a refresh that fails does not fail the todo', async (t) => {
  const hub = await startFakeHub(t)
  hub.respond = () => [200, { ok: true }]
  const api = await startProxy(t, { hub, refreshWorkspaces: async () => { throw new Error('boom') } })
  assert.equal((await api.post('/v1/todo', { text: 'x' })).status, 200)
})

test('other actions do not refresh the workspaces, and neither does standalone mode', async (t) => {
  const hub = await startFakeHub(t)
  hub.respond = () => [200, { ok: true }]
  let refreshed = 0
  const api = await startProxy(t, { hub, refreshWorkspaces: async () => { refreshed++ } })
  await api.post('/v1/deny', { id: 'a' })
  assert.equal(refreshed, 0)
  const alone = await startProxy(t, { mode: 'standalone', reason: 'x', refreshWorkspaces: async () => { refreshed++ } })
  await alone.post('/v1/todo', { text: 'x' })
  assert.equal(refreshed, 0)
})
