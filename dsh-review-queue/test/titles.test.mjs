import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTitleReader, titleTtlFor } from '../titles.js'

const ok = (title) => ({ status: 'fulfilled', value: { title: { title } } })

test('titles are read for the ids asked and a failed or untitled one is left out', async () => {
  const query = { readTitleSnapshots: async (ids) => ids.map((id) => (id === 'bad' ? { status: 'rejected', reason: new Error('x') } : id === 'none' ? { status: 'fulfilled', value: {} } : ok('T ' + id))) }
  const read = createTitleReader(() => query)
  assert.deepEqual([...(await read(['a', 'bad', 'none', 'b']))], [['a', 'T a'], ['b', 'T b']])
})

test('a title that was read is reused (only the ids not known are asked) until it is older than the ttl', async () => {
  const asked = []
  let t = 1000
  const query = { readTitleSnapshots: async (ids) => { asked.push([...ids]); return ids.map((id) => ok('T ' + id)) } }
  const read = createTitleReader(() => query, { now: () => t, ttlMs: 500 })
  await read(['a', 'b'])
  await read(['a', 'b', 'c'])
  assert.deepEqual(asked, [['a', 'b'], ['c']])
  t += 600
  await read(['a'])
  assert.deepEqual(asked.at(-1), ['a'], 'expired: read again')
})

test('titleTtlFor: the default ttl without a watcher, at least 2.5x the watch interval with one (never below the default)', () => {
  assert.equal(titleTtlFor(0), 120_000)
  assert.equal(titleTtlFor(undefined), 120_000)
  assert.equal(titleTtlFor(NaN), 120_000)
  assert.equal(titleTtlFor(-5), 120_000)
  assert.equal(titleTtlFor(1), 150_000, 'a 1 minute watcher: 2.5 min is above the default')
  assert.equal(titleTtlFor(0.5), 120_000, 'never below the default')
  assert.ok(titleTtlFor(2) >= 2.5 * 120_000, 'the default 2 minute watcher')
  assert.equal(titleTtlFor(2), 300_000)
  assert.equal(titleTtlFor(10), 1_500_000)
})

test('a watcher tick every 2 minutes finds the title cached with titleTtlFor(2), and the cache stays bounded by max', async () => {
  let t = 0
  const asked = []
  const query = { readTitleSnapshots: async (ids) => { asked.push([...ids]); return ids.map((id) => ok('T ' + id)) } }
  const read = createTitleReader(() => query, { now: () => t, ttlMs: titleTtlFor(2), max: 3 })
  await read(['a'])
  t += 120_000; await read(['a'])
  t += 120_000; await read(['a'])
  assert.equal(asked.length, 1, 'ticks 2 and 4 minutes later are cache hits')
  await read(['b', 'c', 'd']) // a is evicted: max 3
  assert.deepEqual(asked.at(-1), ['b', 'c', 'd'])
  await read(['a'])
  assert.deepEqual(asked.at(-1), ['a'], 'the oldest entry went when the cache was full')
})

test('a read the caller gave up on still fills the cache, so the next call is answered at once', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  let calls = 0
  const query = { readTitleSnapshots: async (ids) => { calls++; await gate; return ids.map((id) => ok('T ' + id)) } }
  const read = createTitleReader(() => query)
  const first = read(['a']) // the caller (within(..., 3 s)) walks away from this
  release()
  await first
  assert.deepEqual([...(await read(['a']))], [['a', 'T a']])
  assert.equal(calls, 1)
})

test('no service, a service without the method or a throwing one gives an empty map, never an error', async () => {
  assert.equal((await createTitleReader(() => undefined)(['a'])).size, 0)
  assert.equal((await createTitleReader(() => ({}))(['a'])).size, 0)
  assert.equal((await createTitleReader(() => ({ readTitleSnapshots: async () => { throw new Error('boom') } }))(['a'])).size, 0)
  assert.equal((await createTitleReader(() => { throw new Error('no ctx') })(['a'])).size, 0)
})

test('the cache holds at most max titles, the oldest go first', async () => {
  const asked = []
  const query = { readTitleSnapshots: async (ids) => { asked.push([...ids]); return ids.map((id) => ok(id)) } }
  const read = createTitleReader(() => query, { max: 2 })
  await read(['a', 'b', 'c'])
  await read(['c', 'b'])
  await read(['a'])
  assert.deepEqual(asked, [['a', 'b', 'c'], ['a']])
})

test('what a read gave is logged: how many titled, untitled and rejected (the error code only) and how long it took', async () => {
  const lines = []
  const query = { readTitleSnapshots: async (ids) => ids.map((id) => (id === 'bad' ? { status: 'rejected', reason: Object.assign(new Error('secret path C:/x'), { code: 'ENOENT' }) } : id === 'none' ? { status: 'fulfilled', value: {} } : ok('T ' + id))) }
  const read = createTitleReader(() => query, { log: (l) => lines.push(l) })
  await read(['a', 'bad', 'none'])
  assert.equal(lines.length, 1)
  assert.match(lines[0], /titles: read 3 in \d+ ms: 1 titled, 1 untitled, 1 rejected \(ENOENT\)/)
  assert.doesNotMatch(lines[0], /secret/)
})

test('a service that is missing or throws is logged by its error code or name only', async () => {
  const lines = []
  await createTitleReader(() => ({ readTitleSnapshots: async () => { throw new TypeError('secret') } }), { log: (l) => lines.push(l) })(['a'])
  await createTitleReader(() => undefined, { log: (l) => lines.push(l) })(['a'])
  assert.deepEqual(lines, ['titles: read failed: TypeError', 'titles: no session query service'])
})

test('calls that overlap share one read of the same ids, they do not start another each', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const asked = []
  const query = { readTitleSnapshots: async (ids) => { asked.push([...ids]); await gate; return ids.map((id) => ok('T ' + id)) } }
  const read = createTitleReader(() => query)
  const first = read(['a', 'b'])
  const second = read(['a', 'b', 'c'])
  release()
  assert.deepEqual([...(await first)], [['a', 'T a'], ['b', 'T b']])
  assert.deepEqual([...(await second)].sort(), [['a', 'T a'], ['b', 'T b'], ['c', 'T c']])
  assert.deepEqual(asked, [['a', 'b'], ['c']])
})

test('a session with no title yet is not read again on every call, only after the short untitled ttl; a rejected one is asked again at once', async () => {
  const asked = []
  let t = 1000
  const query = { readTitleSnapshots: async (ids) => { asked.push([...ids]); return ids.map((id) => (id === 'bad' ? { status: 'rejected', reason: new Error('x') } : id === 'none' ? { status: 'fulfilled', value: {} } : ok('T ' + id))) } }
  const read = createTitleReader(() => query, { now: () => t, ttlMs: 120_000, untitledTtlMs: 500 })
  assert.deepEqual([...(await read(['a', 'none', 'bad']))], [['a', 'T a']])
  assert.deepEqual([...(await read(['a', 'none', 'bad']))], [['a', 'T a']])
  assert.deepEqual(asked, [['a', 'none', 'bad'], ['bad']], 'the untitled one is not asked again, the rejected one is')
  t += 600
  await read(['none'])
  assert.deepEqual(asked.at(-1), ['none'], 'after the untitled ttl it is asked again')
})

test('fresh: true skips the cached title and any read in flight, asks again, and refreshes the cache', async () => {
  const asked = []
  let name = 'Review PR 5'
  const query = { readTitleSnapshots: async (ids) => { asked.push([...ids]); return ids.map(() => ok(name)) } }
  const read = createTitleReader(() => query, { now: () => 1000, ttlMs: 300_000 })
  assert.deepEqual([...(await read(['a']))], [['a', 'Review PR 5']])
  name = 'Something else'
  assert.deepEqual([...(await read(['a']))], [['a', 'Review PR 5']], 'a normal read still uses the cache')
  assert.deepEqual([...(await read(['a'], { fresh: true }))], [['a', 'Something else']], 'a fresh read sees the rename')
  assert.deepEqual([...(await read(['a']))], [['a', 'Something else']], 'and the cache now holds the new title')
  assert.equal(asked.length, 2)
})

test('fresh: true is not answered by an older read that is still in flight', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const asked = []
  let calls = 0
  const query = { readTitleSnapshots: async (ids) => { asked.push([...ids]); const n = ++calls; if (n === 1) await gate; return ids.map(() => ok(n === 1 ? 'old' : 'new')) } }
  const read = createTitleReader(() => query)
  const slow = read(['a'])
  const fresh = await read(['a'], { fresh: true })
  assert.deepEqual([...fresh], [['a', 'new']])
  release()
  await slow
  assert.deepEqual(asked, [['a'], ['a']])
})
