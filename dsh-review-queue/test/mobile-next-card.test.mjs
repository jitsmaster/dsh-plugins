// After an action on the phone, the app opens the highest-priority remaining card (lowest tier number) instead of going back to the list.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { nextItemRoute } from '../lib/mobile/model.js'

const here = dirname(fileURLToPath(import.meta.url))
const file = join(here, '..', 'lib', 'client.js')
function loadOverlay() {
  let registered
  const sandbox = { window: { __ModuleLoader__: { load: (r) => { registered = r } }, localStorage: { getItem: () => null, setItem() {} } }, console, setTimeout, clearTimeout, setInterval, clearInterval, fetch: () => new Promise(() => {}) }
  vm.runInNewContext(readFileSync(file, 'utf8'), sandbox, { filename: file })
  return registered.factory(() => ({ createElement: () => null, Fragment: Symbol('Fragment'), useState() {}, useEffect() {}, useRef() {}, useSyncExternalStore() {} }))
}
const core = loadOverlay().shared

const it = (id, tier, over = {}) => ({ id, type: 'question', status: 'open', title: id, createdAt: 1, ...(tier === undefined ? {} : { tier: { severity: 'low', urgency: 'free', tier, at: 1 } }), ...over })
const snap = (open) => ({ snapshotId: 'e:1', open, resolved: [] })
const ALL = { type: 'all', query: '' }

test('the shared core exposes nextByPriority', () => {
  assert.equal(typeof core.nextByPriority, 'function')
})

test('opens the lowest tier number among the other open cards', () => {
  const open = [it('a', 2), it('b', 3), it('c', 0), it('d', 1)]
  assert.equal(nextItemRoute(core, snap(open), ALL, 'a'), '/item/c')
  assert.equal(nextItemRoute(core, snap(open), ALL, 'c'), '/item/d')
})

test('goes back to the list when no other card is open, or without a snapshot', () => {
  assert.equal(nextItemRoute(core, snap([it('a', 1)]), ALL, 'a'), '/')
  assert.equal(nextItemRoute(core, snap([]), ALL, 'a'), '/')
  assert.equal(nextItemRoute(core, null, ALL, 'a'), '/')
  assert.equal(nextItemRoute(undefined, snap([it('a', 1), it('b', 1)]), ALL, 'a'), '/')
})

test('follows the Waiting tab and the search the user has on', () => {
  const open = [it('a', 2), it('p', 0, { type: 'permission', title: 'perm' }), it('q', 1)]
  assert.equal(nextItemRoute(core, snap(open), { type: 'question', query: '' }, 'a'), '/item/q')
  assert.equal(nextItemRoute(core, snap(open), { type: 'all', query: 'perm' }, 'a'), '/item/p')
})

test('a session on hold is never picked from All', () => {
  const open = [it('a', 2), it('h', 0, { type: 'onhold' }), it('b', 4)]
  assert.equal(nextItemRoute(core, snap(open), ALL, 'a'), '/item/b')
})

test('ties go to the card earlier in the list; a card without a tier ranks last', () => {
  assert.equal(nextItemRoute(core, snap([it('a', 1), it('x'), it('b', 2), it('c', 2)]), ALL, 'a'), '/item/b')
  assert.equal(nextItemRoute(core, snap([it('a', 1), it('x'), it('y')]), ALL, 'a'), '/item/x')
})

test('a tie follows the order the phone list draws (a session group stays together), not the snapshot order', async () => {
  const ui = await import('../lib/groups-ui.js')
  const open = [it('a', 1, { groupId: 'g1', createdAt: 1 }), it('b', 2, { groupId: 'g2', createdAt: 2 }), it('c', 2, { groupId: 'g1', createdAt: 3 })]
  assert.equal(nextItemRoute(core, snap(open), ALL, 'a'), '/item/b') // no groups module: snapshot order
  assert.equal(nextItemRoute(core, snap(open), ALL, 'a', ui), '/item/c') // the list draws g1 (a, c) before g2 (b)
})

test('the phone views go to the next card after each action, not always to the list', () => {
  const src = readFileSync(join(here, '..', 'lib', 'mobile', 'views.js'), 'utf8')
  assert.match(src, /nextItemRoute/)
  for (const path of ['/v1/approve', '/v1/deny', '/v1/reviewed', '/v1/archive', '/v1/todo-confirm', '/v1/paused-dismiss']) {
    const lines = src.split('\n').filter((l) => l.includes("'" + path + "'"))
    assert.ok(lines.length > 0, path + ' call site exists')
    for (const line of lines) assert.match(line, /actGo\(/, path + ' goes through actGo (every call site)')
  }
})

test('nextItemRoute skips excluded ids (siblings resolved by "Approve all")', () => {
  const open = [it('a', 2), it('s1', 0), it('b', 3)]
  assert.equal(nextItemRoute(core, snap(open), ALL, 'a'), '/item/s1')
  assert.equal(nextItemRoute(core, snap(open), ALL, 'a', undefined, ['s1']), '/item/b')
  assert.equal(nextItemRoute(core, snap([it('a', 1), it('s1', 0)]), ALL, 'a', undefined, ['s1']), '/')
})

test('the phone "Approve all identical" passes the sibling ids to actGo', () => {
  const src = readFileSync(join(here, '..', 'lib', 'mobile', 'views.js'), 'utf8')
  const lines = src.split('\n').filter((l) => l.includes("'/v1/approve-similar'"))
  assert.ok(lines.length > 0, 'approve-similar call site exists')
  for (const line of lines) assert.match(line, /actGo\(.*similarIds\(/)
})

test('phone archive-session and follow-handoff pass the session siblings to goNext', () => {
  const src = readFileSync(join(here, '..', 'lib', 'mobile', 'views.js'), 'utf8')
  assert.match(src, /sessionIds\(/)
  const follows = src.split('\n').filter((l) => l.includes("'/v1/follow-handoff'"))
  assert.ok(follows.length > 0, 'follow-handoff call site exists')
  for (const follow of follows) assert.match(follow, /actGo\(.*sessionIds\(/, 'follow-handoff excludes the session siblings')
  assert.match(src, /onDone=\$\{\(same\) => goNext\(item\.id, same\)\}/, 'the archive buttons forward the siblings')
  assert.match(src, /onDone\(same\)/, 'ArchiveSessionButton hands the siblings to onDone')
})

test('nextItemRoute skips every card of the archived session', () => {
  const open = [it('a', 2, { sessionId: 'S' }), it('b', 0, { sessionId: 'S' }), it('c', 1, { sessionId: 'T' })]
  assert.equal(nextItemRoute(core, snap(open), ALL, 'a', undefined, core.sessionIds(open, open[0])), '/item/c')
})

test('the phone route encodes the id, so an id with %, # or / still opens that card', () => {
  const open = [it('a', 2), it('x%y/z#w', 0)]
  assert.equal(nextItemRoute(core, snap(open), ALL, 'a'), '/item/' + encodeURIComponent('x%y/z#w'))
  assert.equal(decodeURIComponent(nextItemRoute(core, snap(open), ALL, 'a').slice('/item/'.length)), 'x%y/z#w')
})

test('the phone item body is keyed by the item id, so local state (a todo workspace pick) never leaks from one card to the next', () => {
  const src = readFileSync(join(here, '..', 'lib', 'mobile', 'views.js'), 'utf8')
  assert.match(src, /<\$\{Body\} key=\$\{item\.id\} item=\$\{item\} \/>/)
})

test('/v1/archive (merged-PR and archive-offer cards) excludes the session siblings on the phone and the desktop', () => {
  const views = readFileSync(join(here, '..', 'lib', 'mobile', 'views.js'), 'utf8')
  const lines = views.split('\n').filter((l) => l.includes("'/v1/archive'"))
  assert.equal(lines.length, 2)
  for (const l of lines) assert.match(l, /sessionIds\(/)
  const client = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')
  const dl = client.split('\n').filter((l) => l.includes('"/v1/archive"') && l.includes('advance: true'))
  assert.equal(dl.length, 2)
  for (const l of dl) assert.match(l, /exclude: sessionIds\(/)
})
