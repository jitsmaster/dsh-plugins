// The phone side of the /dream card (lib/mobile/model.js, lib/mobile/views.js): the nav badge never counts it, the Dreaming tab is there with
// its count and list, and the empty state ignores it. The helpers are the desktop's own (exports.shared of lib/client.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { listModel, navCounts } from '../lib/mobile/model.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
function loadOverlay() {
  let registered
  const file = join(root, 'lib', 'client.js')
  const sandbox = { window: { __ModuleLoader__: { load: (r) => { registered = r } }, localStorage: { getItem: () => null, setItem() {} } }, console, setTimeout, clearTimeout, setInterval, clearInterval, fetch: () => new Promise(() => {}) }
  vm.runInNewContext(readFileSync(file, 'utf8'), sandbox, { filename: file })
  return registered.factory(() => ({ createElement: () => null, Fragment: Symbol('Fragment'), useState() {}, useEffect() {}, useRef() {}, useSyncExternalStore() {} }))
}
const core = loadOverlay().shared
const dream = (over = {}) => ({ id: 'd1', type: 'dream', status: 'open', createdAt: 1, title: 'Dreaming', payload: { summary: 's', changes: [] }, ...over })
const question = (over = {}) => ({ id: 'q1', type: 'question', status: 'open', createdAt: 1, sessionId: 's1', title: 'Q', payload: { questions: [] }, ...over })
const all = { type: 'all', query: '' }

test('the phone nav badge does not count a dream card', () => {
  assert.equal(navCounts(core, { open: [dream()], resolved: [] }).waiting, 0)
  assert.equal(listModel(core, { open: [dream()], resolved: [] }, all).waiting, 0)
  assert.equal(navCounts(core, { open: [dream(), question()], resolved: [] }).waiting, 1)
})

test('one open dream card gives a Dreaming tab with count 1 and its list holds the card', () => {
  const snap = { open: [dream()], resolved: [] }
  const m = listModel(core, snap, all)
  const tab = m.tabs.find((t) => t.type === 'dream')
  assert.ok(tab, 'the Dreaming tab is shown')
  assert.equal(tab.label, 'Dreaming')
  assert.equal(tab.count, 1)
  assert.deepEqual(m.open.map((i) => i.id), [], 'All never lists it')
  const on = listModel(core, snap, { type: 'dream', query: '' })
  assert.deepEqual(on.open.map((i) => i.id), ['d1'])
  assert.equal(on.tabs.find((t) => t.type === 'dream').on, true)
})

test('without a dream card there is no Dreaming tab, and a search narrows its count', () => {
  assert.equal(listModel(core, { open: [question()], resolved: [] }, all).tabs.some((t) => t.type === 'dream'), false)
  const snap = { open: [dream(), dream({ id: 'd2', payload: { summary: 'other thing' } })], resolved: [] }
  assert.equal(listModel(core, snap, { type: 'all', query: 'other' }).tabs.find((t) => t.type === 'dream').count, 1)
})

test('the phone empty state uses the shared rule that ignores dream and held items', () => {
  const views = readFileSync(join(root, 'lib', 'mobile', 'views.js'), 'utf8')
  assert.match(views, /all\.some\(\(i\) => c\.isWaitingListItem\(i\)\)/)
})

test('"not-waiting" reads as words on the phone (it uses the shared errorText)', () => {
  assert.equal(core.errorText(409, { error: 'not-waiting' }), 'That dream is no longer waiting. Run /dream again.')
})

test('phone resolution text and heading for a dream card come from the shared helpers', () => {
  assert.equal(core.resolutionText({ type: 'dream', resolution: { kind: 'dream-applied' } }), 'Memory changes applied')
  assert.equal(core.cardTitle(dream({ payload: { changes: [{}, {}, {}] } })), '3 memory changes proposed')
})


test('phone Apply opens a confirm sheet first and only the sheet posts the apply decision', () => {
  const src = readFileSync(join(root, 'lib', 'mobile', 'views.js'), 'utf8')
  const body = src.slice(src.indexOf('function DreamBody'), src.indexOf('function PrStatusBody'))
  assert.match(body, /onClick=\$\{\(\) => setAsk\(true\)\}>\$\{busy \? 'Applying…' : 'Apply…'\}/)
  assert.match(body, /<\$\{Sheet\} title="Apply these memory changes\?"/)
  const applyPosts = body.match(/decision: 'apply'/g) || []
  assert.equal(applyPosts.length, 1)
  assert.ok(body.indexOf("decision: 'apply'") > body.indexOf('<${Sheet}'), 'the apply post sits inside the sheet confirm handler')
  assert.match(body, /decision: 'reject'/)
})
