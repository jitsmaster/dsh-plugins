// Unsaved edits in the right panel's editor: git-view reports them through onDirtyChange, and closing the panel, showing another file or selecting another card asks first.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadClient, need, el, findAll } from './client-todo-helpers.mjs'

const GV = { DiffPanel: function DiffPanel() { return null } }
const load = (opts = {}) => {
  const posts = []
  const fetchImpl = async (url, init) => { posts.push([url, init && init.body ? JSON.parse(init.body) : undefined]); return opts.failPosts ? { ok: false, status: 500, json: async () => ({ ok: false }) } : { ok: true, status: 200, json: async () => ({ ok: true }) } }
  const r = loadClient({ fetchImpl, react: { createElement: el }, globals: { AbortController, AbortSignal }, requireImpl: (spec) => { if (spec === 'dsh-git-view/client') return GV; throw new Error('unexpected ' + spec) } })
  const asked = []
  r.win.confirmAnswer = false
  r.win.confirm = (m) => { asked.push(m); return r.win.confirmAnswer }
  const host = []
  r.T.setHostOpen((id) => { host.push(id); if (opts.hostFails) throw new Error('gone'); return opts.hostRejects ? Promise.reject(new Error('gone')) : undefined })
  return { ...r, asked, posts, host }
}
const files = [{ path: 'a.js', status: 'M', scope: 'all', added: 1, deleted: 0 }, { path: 'n.txt', status: 'A', scope: 'untracked', added: 2, deleted: 0 }]
const params = (over = {}) => ({ sessionId: 's1', itemId: 'q1', path: 'a.js', scope: 'all', status: 'M', files, ...over })
/** Opens the diff panel on a.js, renders DiffPanelView and returns its DiffPanel props (onDirtyChange, onBack). */
const openDiff = (T) => {
  T.openPanel('diff', params())
  const tree = T.DiffPanelView({ params: params() })
  return { tree, dp: findAll(tree, (n) => n.type === GV.DiffPanel)[0].props, buttons: findAll(tree, (n) => n.type === 'button') }
}
const plain = (v) => JSON.parse(JSON.stringify(v))

test('DiffPanelView gives DiffPanel an onDirtyChange that sets the panel dirty flag, and false clears it', () => {
  const { T } = load()
  need(T, 'isPanelDirty')
  const { dp } = openDiff(T)
  assert.equal(typeof dp.onDirtyChange, 'function')
  assert.equal(T.isPanelDirty(), false)
  dp.onDirtyChange(true); assert.equal(T.isPanelDirty(), true)
  dp.onDirtyChange(false); assert.equal(T.isPanelDirty(), false)
})

test('confirmLeavePanel: true without asking when clean; asks when dirty and takes the injected answer; confirmed clears the flag', () => {
  const { T, asked } = load()
  need(T, 'confirmLeavePanel')
  assert.equal(T.confirmLeavePanel(() => { throw new Error('must not ask') }), true)
  const { dp } = openDiff(T)
  dp.onDirtyChange(true)
  const q = []
  assert.equal(T.confirmLeavePanel((m) => { q.push(m); return false }), false)
  assert.deepEqual(q, ['Discard your unsaved edits?']); assert.equal(T.isPanelDirty(), true, 'refused: still dirty')
  assert.equal(T.confirmLeavePanel(() => true), true)
  assert.equal(T.isPanelDirty(), false)
  assert.deepEqual(asked, [], 'the injected answer replaces window.confirm')
})

test('closePanel (the X button and Esc) asks only when dirty; refused keeps the panel and the flag, confirmed closes it', () => {
  const { T, win, asked } = load()
  const { dp } = openDiff(T)
  T.closePanel()
  assert.deepEqual([T.state.panel.open, asked.length], [false, 0], 'clean: no prompt')
  const again = openDiff(T); again.dp.onDirtyChange(true)
  T.closePanel()
  assert.deepEqual([T.state.panel.open, T.isPanelDirty(), asked], [true, true, ['Discard your unsaved edits?']], 'refused')
  win.confirmAnswer = true
  T.closePanel()
  assert.deepEqual([T.state.panel.open, T.isPanelDirty(), asked.length], [false, false, 2], 'confirmed')
  assert.equal(typeof dp.onDirtyChange, 'function')
})

test('the editor\'s own Back asked already: onBack closes the dirty panel without a second prompt', () => {
  const { T, asked } = load()
  const { dp } = openDiff(T)
  dp.onDirtyChange(true)
  dp.onBack()
  assert.deepEqual([T.state.panel.open, T.isPanelDirty(), asked.length], [false, false, 0])
})

test('openPanel to another file asks only when dirty; refused keeps the file, confirmed switches; the same file never asks', () => {
  const { T, win, asked } = load()
  const { dp, buttons } = openDiff(T)
  buttons[1].props.onClick()
  assert.equal(plain(T.state.panel.params).path, 'n.txt'); assert.equal(asked.length, 0, 'clean: no prompt')
  T.openPanel('diff', params()); dp.onDirtyChange(true) // back on a.js, dirty
  T.openPanel('diff', params({ path: 'a.js' }))
  assert.equal(asked.length, 0, 'the same file')
  buttons[1].props.onClick()
  assert.deepEqual([plain(T.state.panel.params).path, T.isPanelDirty(), asked.length], ['a.js', true, 1], 'refused: still on a.js and dirty')
  win.confirmAnswer = true
  buttons[1].props.onClick()
  assert.deepEqual([plain(T.state.panel.params).path, T.isPanelDirty(), asked.length], ['n.txt', false, 2], 'confirmed')
})

test('selecting another card asks while the panel is dirty; the card of the panel, and a clean panel, never ask', () => {
  const { T, win, asked } = load()
  T.set({ open: [{ id: 'q1', type: 'question', sessionId: 's1' }, { id: 'q2', type: 'question', sessionId: 's2' }], selected: 'q1' })
  const { dp } = openDiff(T)
  assert.equal(T.selectItem('q2'), true); assert.equal(asked.length, 0, 'clean: no prompt'); assert.equal(T.state.panel.open, false)
  openDiff(T); T.selectItem('q1'); dp.onDirtyChange(true)
  assert.equal(T.selectItem('q1'), true); assert.deepEqual([asked.length, T.state.panel.open], [0, true], 'the panel\'s own card')
  assert.equal(T.selectItem('q2'), false)
  assert.deepEqual([T.state.selected, T.state.panel.open, T.isPanelDirty(), asked.length], ['q1', true, true, 1], 'refused: nothing changes')
  win.confirmAnswer = true
  assert.equal(T.selectItem('q2'), true)
  assert.deepEqual([T.state.selected, T.state.panel.open, T.isPanelDirty(), asked.length], ['q2', false, false, 2], 'confirmed')
})

// ---- the exits that used to drop unsaved edits silently, and the editor's own keystrokes

test('the header Panel toggle asks only when it would hide a dirty open panel; refused keeps it open, confirmed hides it, showing never asks', () => {
  const { T, win, asked } = load()
  const { dp } = openDiff(T)
  T.togglePanel()
  assert.deepEqual([T.state.panel.open, asked.length], [false, 0], 'clean: hides without a prompt')
  T.togglePanel()
  assert.deepEqual([T.state.panel.open, asked.length], [true, 0], 'showing a hidden panel never asks')
  dp.onDirtyChange(true)
  T.togglePanel()
  assert.deepEqual([T.state.panel.open, T.isPanelDirty(), asked], [true, true, ['Discard your unsaved edits?']], 'refused: still open and dirty')
  win.confirmAnswer = true
  T.togglePanel()
  assert.deepEqual([T.state.panel.open, T.isPanelDirty(), asked.length], [false, false, 2], 'confirmed')
})

test('closing the overlay (setOverlay(false): X, Esc, Ctrl+Alt+L, header button) asks while dirty; refused keeps everything, confirmed closes; opening never asks', () => {
  const { T, win, asked } = load()
  T.setOverlay(true)
  openDiff(T)
  T.setOverlay(false)
  assert.deepEqual([T.state.overlay, asked.length], [false, 0], 'clean: no prompt')
  T.setOverlay(true)
  const { dp } = openDiff(T); dp.onDirtyChange(true)
  T.setOverlay(true)
  assert.equal(asked.length, 0, 'opening never asks')
  T.setOverlay(false)
  assert.deepEqual([T.state.overlay, T.state.panel.open, T.isPanelDirty(), asked.length], [true, true, true, 1], 'refused: overlay and panel stay')
  T.overlayKey({ key: 'Escape' }) // closes the panel first, asks, refused
  assert.deepEqual([T.state.overlay, T.state.panel.open, asked.length], [true, true, 2])
  win.confirmAnswer = true
  T.setOverlay(false)
  assert.deepEqual([T.state.overlay, T.state.panel.open, T.isPanelDirty(), asked.length], [false, false, false, 3], 'confirmed')
})

test('the backdrop press and the overlay X ask while dirty; refused keeps the overlay, confirmed closes it; a press inside the card never closes', () => {
  const { T, win, asked } = load()
  need(T, 'Overlay')
  T.applySnapshot({ snapshotId: 'e:1', open: [{ id: 'q1', type: 'question', status: 'open', sessionId: 's1' }], resolved: [] })
  T.setOverlay(true); T.set({ selected: 'q1' })
  const { dp } = openDiff(T); dp.onDirtyChange(true)
  const backdrop = () => T.Overlay().props
  const x = () => findAll(T.Head({ snap: T.state.snap }), (n) => n.props?.className === 'rq-iconx')[0].props
  const outer = {}
  backdrop().onMouseDown({ target: {}, currentTarget: outer })
  assert.deepEqual([T.state.overlay, asked.length], [true, 0], 'a press that did not start on the backdrop')
  backdrop().onMouseDown({ target: outer, currentTarget: outer })
  x().onClick()
  assert.deepEqual([T.state.overlay, T.state.panel.open, T.isPanelDirty(), asked.length], [true, true, true, 2], 'both refused')
  win.confirmAnswer = true
  backdrop().onMouseDown({ target: outer, currentTarget: outer })
  assert.deepEqual([T.state.overlay, T.state.panel.open, T.isPanelDirty(), asked.length], [false, false, false, 3], 'confirmed via the backdrop')
  T.setOverlay(true); T.set({ selected: 'q1' })
  openDiff(T).dp.onDirtyChange(true)
  x().onClick()
  assert.deepEqual([T.state.overlay, T.isPanelDirty(), asked.length], [false, false, 4], 'confirmed via the X')
})
test('advancing after a resolve asks before anything is posted; refused posts nothing and keeps the card and the panel, confirmed posts and advances', async () => {
  const { T, win, asked, posts } = load()
  const cards = [{ id: 'q1', type: 'question', status: 'open', sessionId: 's1' }, { id: 'q2', type: 'question', status: 'open', sessionId: 's2' }]
  T.applySnapshot({ snapshotId: 'e:1', open: cards, resolved: [] })
  T.set({ selected: 'q1' })
  const { dp } = openDiff(T)
  assert.equal(await T.act('/v1/reviewed', { id: 'q1' }, 'q1', { advance: true }), true)
  assert.deepEqual([posts.length, asked.length, T.state.selected], [1, 0, 'q2'], 'clean: posts and advances, no prompt')
  T.set({ selected: 'q1' }); openDiff(T); dp.onDirtyChange(true)
  assert.equal(await T.act('/v1/reviewed', { id: 'q1' }, 'q1', { advance: true }), false)
  assert.deepEqual([posts.length, asked.length, T.state.selected, T.state.panel.open, T.isPanelDirty(), !!T.state.busy.q1], [1, 1, 'q1', true, true, false], 'refused: nothing posted, nothing changed')
  assert.equal(await T.act('/v1/read', { id: 'q1' }, 'q1'), true)
  assert.deepEqual([posts.length, asked.length, T.state.panel.open], [2, 1, true], 'an action that does not advance never asks')
  win.confirmAnswer = true
  assert.equal(await T.act('/v1/reviewed', { id: 'q1' }, 'q1', { advance: true }), true)
  assert.deepEqual([posts.length, asked.length, T.state.selected, T.state.panel.open, T.isPanelDirty()], [3, 2, 'q2', false, false], 'confirmed: posted and advanced')
})

// Monaco's focused element is div.native-edit-context (Chrome / Edge editContext): a DIV that is not contentEditable, only its ancestors tell it is the editor.
const monacoTarget = (cls = '.monaco-editor') => ({ tagName: 'DIV', isContentEditable: false, closest: (sel) => (sel.includes(cls) ? {} : null) })
test('keyAction ignores keystrokes typed in the Monaco editor (also the diff editor), but not on a plain DIV with closest', () => {
  const { T } = load()
  for (const target of [monacoTarget('.monaco-editor'), monacoTarget('.monaco-diff-editor')]) {
    for (const [key, extra] of [['e', {}], ['r', {}], ['j', {}], ['k', {}], ['ArrowDown', {}], ['ArrowUp', {}], ['A', { shiftKey: true }], ['D', { shiftKey: true }]]) assert.equal(T.keyAction({ key, target, ...extra }), undefined, key)
  }
  assert.equal(T.keyAction({ key: 'e', target: { tagName: 'DIV', isContentEditable: false, closest: () => null } }), 'reviewed')
  assert.equal(T.keyAction({ key: 'e', target: { tagName: 'DIV' } }), 'reviewed', 'a target without closest still works')
})

test('overlayKey does nothing for keys typed in the Monaco editor: no card action, no Esc close', () => {
  const { T, posts, asked } = load()
  T.applySnapshot({ snapshotId: 'e:1', open: [{ id: 'q1', type: 'question', status: 'open', sessionId: 's1' }, { id: 'q2', type: 'question', status: 'open', sessionId: 's2' }], resolved: [] })
  T.setOverlay(true); T.set({ selected: 'q1' })
  const { dp } = openDiff(T); dp.onDirtyChange(true)
  const target = monacoTarget(), before = posts.length // opening the overlay itself may post (e.g. a seen mark)
  let prevented = 0
  for (const key of ['e', 'j', 'r']) T.overlayKey({ key, target, preventDefault() { prevented++ } })
  T.overlayKey({ key: 'A', shiftKey: true, target, preventDefault() { prevented++ } })
  T.overlayKey({ key: 'Escape', target, preventDefault() { prevented++ } })
  assert.deepEqual([posts.length - before, prevented, T.state.selected, T.state.overlay, T.state.panel.open, T.isPanelDirty(), asked.length], [0, 0, 'q1', true, true, true, 0])
})
// ---- opening a session and switching tabs also drop the panel: they ask first too

test('act(advance) whose post fails keeps the dirty flag: the card and its editor stay, so the edits are still unsaved', async () => {
  const { T, win, asked } = load({ failPosts: true })
  T.applySnapshot({ snapshotId: 'e:1', open: [{ id: 'q1', type: 'question', status: 'open', sessionId: 's1' }, { id: 'q2', type: 'question', status: 'open', sessionId: 's2' }], resolved: [] })
  T.set({ selected: 'q1' })
  const { dp } = openDiff(T); dp.onDirtyChange(true)
  win.confirmAnswer = true
  assert.equal(await T.act('/v1/reviewed', { id: 'q1' }, 'q1', { advance: true }), false)
  assert.deepEqual([asked.length, T.state.selected, T.state.panel.open, T.isPanelDirty()], [1, 'q1', true, true])
})

const twoCards = (T) => { T.applySnapshot({ snapshotId: 'e:1', open: [{ id: 'q1', type: 'question', status: 'open', sessionId: 's1' }, { id: 'q2', type: 'question', status: 'open', sessionId: 's2' }], resolved: [] }); T.set({ selected: 'q1' }) }

test('openSession (Open session, Git view, answer-then-open) asks while dirty before the host is called; refused does nothing, confirmed opens and closes the overlay', () => {
  const { T, win, asked, host } = load()
  twoCards(T); T.setOverlay(true)
  const item = { id: 'q1', type: 'question', sessionId: 's1' }
  const { dp } = openDiff(T)
  T.openSession(item)
  assert.deepEqual([host, asked.length, T.state.overlay], [['s1'], 0, false], 'clean: opens without a prompt')
  T.setOverlay(true); openDiff(T).dp.onDirtyChange(true)
  T.openSession(item)
  assert.deepEqual([host.length, asked, T.state.overlay, T.state.panel.open, T.isPanelDirty()], [1, ['Discard your unsaved edits?'], true, true, true], 'refused: host not called, overlay, panel and flag stay')
  T.viewChanges(item)
  assert.deepEqual([host.length, asked.length, T.state.overlay, T.isPanelDirty()], [1, 2, true, true], 'Git view asks too and is refused')
  win.confirmAnswer = true
  T.openSession(item)
  assert.deepEqual([host.length, asked.length, T.state.overlay, T.isPanelDirty()], [2, 3, false, false], 'confirmed: opened')
  void dp
})

test('openSession without a host does nothing and does not ask', () => {
  const { T, asked } = load()
  T.setHostOpen(undefined)
  T.setOverlay(true); openDiff(T).dp.onDirtyChange(true)
  T.openSession({ id: 'q1', type: 'question', sessionId: 's1' })
  assert.deepEqual([asked.length, T.state.overlay, T.isPanelDirty()], [0, true, true])
})

test('openSession whose host call fails after a confirmed prompt keeps the overlay and puts the dirty flag back (sync throw and async reject)', async () => {
  for (const opts of [{ hostFails: true }, { hostRejects: true }]) {
    const { T, win, asked, host } = load(opts)
    twoCards(T); T.setOverlay(true); openDiff(T).dp.onDirtyChange(true)
    win.confirmAnswer = true
    T.openSession({ id: 'q1', type: 'question', sessionId: 's1' })
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual([host.length, asked.length, T.state.overlay, T.state.panel.open, T.isPanelDirty(), T.state.errors.q1], [1, 1, true, true, true, 'That session no longer exists.'], JSON.stringify(opts))
  }
})

test('setView asks while the panel is dirty and the switch drops it (Resolved, Rules, Phone, the AI chips); refused changes nothing, confirmed switches; clean never asks', () => {
  const { T, win, asked } = load()
  twoCards(T); T.setOverlay(true)
  const { dp } = openDiff(T)
  T.setView('resolved')
  assert.deepEqual([T.state.showResolved, asked.length], [true, 0], 'clean: no prompt')
  T.setView('waiting'); T.set({ selected: 'q1' }); openDiff(T).dp.onDirtyChange(true)
  for (const view of ['resolved', 'rules', 'phone', 'held']) {
    T.setView(view)
    assert.deepEqual([T.state.showResolved, T.state.showRules, T.state.showPhone, T.state.showHeld, T.state.selected, T.state.panel.open, T.isPanelDirty()], [false, false, false, false, 'q1', true, true], view + ' refused')
  }
  assert.equal(asked.length, 4)
  win.confirmAnswer = true
  T.setView('rules')
  assert.deepEqual([T.state.showRules, T.isPanelDirty(), asked.length], [true, false, 5], 'confirmed')
})

test('setView on the current tab asks only when selecting nothing would drop the panel, never when the panel stays on its card', () => {
  const { T, asked } = load()
  twoCards(T); T.setOverlay(true)
  openDiff(T).dp.onDirtyChange(true)
  T.setView('waiting') // q1 is open[0]: with nothing selected the panel stays on it
  assert.deepEqual([asked.length, T.state.panel.open, T.isPanelDirty()], [0, true, true])
  const { dp } = openDiff(T); dp.onDirtyChange(false)
  T.set({ selected: 'q2' }); T.openPanel('diff', params({ itemId: 'q2' })); dp.onDirtyChange(true) // the panel belongs to q2, which is not open[0]
  T.setView('waiting')
  assert.deepEqual([asked.length, T.state.selected, T.state.panel.open, T.isPanelDirty()], [1, 'q2', true, true], 'clicking the tab would select q1 and drop the q2 panel: asks, refused')
})