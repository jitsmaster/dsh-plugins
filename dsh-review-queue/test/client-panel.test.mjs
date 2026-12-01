// The right panel of the queue overlay: state, the view registry, the shell, Esc order, selection rules and layout CSS.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadClient, need, el, findAll, textOf } from './client-todo-helpers.mjs'

const react = { createElement: el }
const load = () => loadClient({ react, globals: { AbortController, AbortSignal } })
const plain = (v) => JSON.parse(JSON.stringify(v))
/** The panel state as a plain object that keeps its undefined keys (a JSON copy would drop them). */
const panelOf = (T) => { const p = T.state.panel; return { open: p.open, view: p.view, params: p.params === undefined ? undefined : plain(p.params) } }
const item = (id, over = {}) => ({ id, type: 'question', status: 'open', position: 1, createdAt: 1, sessionId: 's-' + id, title: 'T ' + id, summary: 'x', payload: {}, ...over })
const esc = (T) => T.overlayKey({ key: 'Escape', preventDefault() {}, target: {} })
const Comp = function Comp() { return null }

test('the panel state starts closed with no view', () => {
  const { T } = load()
  assert.deepEqual(panelOf(T), { open: false, view: undefined, params: undefined })
})

test('openPanel, closePanel and togglePanel move the state; toggle does nothing before a view was ever set', () => {
  const { T } = load()
  for (const n of ['registerPanelView', 'openPanel', 'closePanel', 'togglePanel', 'panelShown', 'PanelPane']) need(T, n)
  T.togglePanel()
  assert.deepEqual(panelOf(T), { open: false, view: undefined, params: undefined }, 'no view: nothing happens')
  T.openPanel('x', { itemId: 'a' })
  assert.deepEqual(panelOf(T), { open: true, view: 'x', params: { itemId: 'a' } })
  T.closePanel()
  assert.deepEqual(panelOf(T), { open: false, view: 'x', params: { itemId: 'a' } }, 'close keeps the view')
  T.togglePanel()
  assert.equal(T.state.panel.open, true)
  T.togglePanel()
  assert.equal(T.state.panel.open, false)
})

test('PanelPane renders the registered view with the params and its title', () => {
  const { T } = load()
  T.registerPanelView('x', { title: 'X', Component: Comp })
  T.openPanel('x', { itemId: 'a' })
  const tree = T.PanelPane()
  assert.match(textOf(findAll(tree, (n) => /\brq-panel-h\b/.test(n.props?.className ?? ''))[0]), /X/)
  const mounted = findAll(tree, (n) => n.type === Comp)
  assert.equal(mounted.length, 1)
  assert.deepEqual(plain(mounted[0].props.params), { itemId: 'a' })
  assert.equal(tree.props['data-rq'], 'panel')
})

test('PanelPane: a title function gets the params; an unknown view says it is not available', () => {
  const { T } = load()
  T.registerPanelView('fn', { title: (p) => 'Changes of ' + p.itemId, Component: Comp })
  T.openPanel('fn', { itemId: 'zed' })
  assert.match(textOf(T.PanelPane()), /Changes of zed/)
  T.openPanel('nope', { itemId: 'a' })
  const tree = T.PanelPane()
  assert.match(textOf(tree), /This view is not available/)
  assert.equal(findAll(tree, (n) => n.type === Comp).length, 0)
})

test('Esc closes one layer per press: dialog, todo form, panel, overlay', () => {
  const { T } = load()
  T.state.snap = { snapshotId: 'e:1', open: [item('a')], resolved: [] }
  T.set({ overlay: true, selected: 'a', dialog: { kind: 'hold', id: 'a', text: '' }, todoForm: { open: true, text: 'draft', workspaceId: '', sparc: false, busy: false } })
  T.openPanel('x', { itemId: 'a' })
  esc(T)
  assert.equal(T.state.dialog, null)
  assert.equal(T.state.todoForm.open, true)
  assert.equal(T.state.panel.open, true)
  esc(T)
  assert.equal(T.state.todoForm.open, false)
  assert.equal(T.state.panel.open, true)
  esc(T)
  assert.equal(T.state.panel.open, false)
  assert.equal(T.state.overlay, true)
  esc(T)
  assert.equal(T.state.overlay, false)
})

test('Esc on the Phone tab ignores a panel that is not drawn there: it goes back to the previous tab first', () => {
  const { T } = load()
  T.state.snap = { snapshotId: 'e:1', open: [item('a')], resolved: [] }
  T.set({ overlay: true, selected: 'a', showPhone: true, phoneFrom: 'waiting' })
  T.openPanel('x', { itemId: 'a' })
  esc(T)
  assert.equal(T.state.showPhone, false, 'the first Esc leaves the Phone tab')
  assert.equal(T.state.panel.open, true, 'the invisible panel was not consumed')
  assert.equal(T.state.overlay, true)
  esc(T)
  assert.equal(T.state.panel.open, false, 'back on the list the panel is shown, so Esc closes it')
  assert.equal(T.state.overlay, true)
})

test('Esc on the Rules and Resolved tabs does not consume a panel that is not drawn there', () => {
  for (const flag of ['showRules', 'showResolved']) {
    const { T } = load()
    T.state.snap = { snapshotId: 'e:1', open: [item('a')], resolved: [] }
    T.set({ overlay: true, selected: 'a', [flag]: true })
    T.openPanel('x', { itemId: 'a' })
    esc(T)
    assert.equal(T.state.overlay, false, flag + ': Esc closes the overlay')
    assert.equal(T.state.panel.open, false, 'setOverlay(false) closes the panel')
  }
})
test('Esc leaves the overlay alone for a panel that is open but not shown for the selected card', () => {
  const { T } = load()
  T.state.snap = { snapshotId: 'e:1', open: [item('a'), item('b')], resolved: [] }
  T.set({ overlay: true, selected: 'b' })
  T.openPanel('x', { itemId: 'a' })
  esc(T)
  assert.equal(T.state.overlay, false, 'the panel is not on show, so Esc closes the overlay')
})

test('selectItem of another card closes the panel; of the current card keeps it; setOverlay(false) closes it', () => {
  const { T } = load()
  T.set({ selected: 'a' })
  T.openPanel('x', { itemId: 'a' })
  T.selectItem('a')
  assert.equal(T.state.panel.open, true)
  T.selectItem('b')
  assert.equal(T.state.panel.open, false)
  assert.equal(T.state.panel.view, 'x', 'the view is kept')
  T.openPanel('x', { itemId: 'b' })
  T.setOverlay(false)
  assert.equal(T.state.panel.open, false)
})

test('selectItem of the displayed card keeps the panel when nothing is selected yet (the first card shows through the fallback)', () => {
  const { T } = load()
  T.state.snap = { snapshotId: 'e:1', open: [item('a'), item('b')], resolved: [] }
  T.set({ selected: null })
  assert.equal(T.state.selected, null)
  assert.equal(T.visibleOpen()[0].id, 'a', 'a is displayed through the open[0] fallback')
  T.openPanel('x', { itemId: 'a' })
  T.selectItem('a')
  assert.equal(T.state.panel.open, true, 're-selecting the displayed card keeps its panel')
  T.selectItem('b')
  assert.equal(T.state.panel.open, false, 'another card still closes it')
})

test('panelShown: only when open and the selected card is the panel’s own', () => {
  const { T } = load()
  const st = (open, itemId) => ({ panel: { open, view: 'x', params: itemId ? { itemId } : undefined } })
  assert.equal(T.panelShown(st(true, 'a'), { id: 'a' }), true)
  assert.equal(!!T.panelShown(st(true, 'a'), { id: 'b' }), false)
  assert.equal(!!T.panelShown(st(true, 'a'), undefined), false)
  assert.equal(!!T.panelShown(st(false, 'a'), { id: 'a' }), false)
  assert.equal(!!T.panelShown(st(true, undefined), { id: 'a' }), false)
})

test('Panel adds the third column only while the panel is shown for the selected card', () => {
  const { T } = load()
  T.registerPanelView('x', { title: 'X', Component: Comp })
  T.state.snap = { snapshotId: 'e:1', open: [item('a')], resolved: [] }
  T.set({ selected: 'a' })
  const split = (tree) => findAll(tree, (n) => /\brq-split\b/.test(n.props?.className ?? ''))[0]
  assert.doesNotMatch(split(T.Panel()).props.className, /rq-with-panel/)
  assert.equal(findAll(T.Panel(), (n) => n.type === T.PanelPane).length, 0)
  T.openPanel('x', { itemId: 'a' })
  assert.match(split(T.Panel()).props.className, /rq-with-panel/)
  assert.equal(findAll(T.Panel(), (n) => n.type === T.PanelPane).length, 1)
})

test('the Head shows the panel toggle only while the panel has a view for the selected card', () => {
  const { T } = load()
  T.state.snap = { snapshotId: 'e:1', open: [item('a'), item('b')], resolved: [] }
  T.set({ selected: 'a' })
  const toggles = () => findAll(T.Head({ snap: T.state.snap }), (n) => n.props?.['data-rq'] === 'panel-toggle')
  assert.equal(toggles().length, 0)
  T.openPanel('x', { itemId: 'a' })
  let btn = toggles()
  assert.equal(btn.length, 1)
  assert.equal(btn[0].props['aria-pressed'], true)
  assert.equal(btn[0].props['aria-label'], 'Show or hide the panel')
  assert.equal(btn[0].props.onClick, T.togglePanel)
  T.closePanel()
  btn = toggles()
  assert.equal(btn.length, 1)
  assert.equal(btn[0].props['aria-pressed'], false)
})

test('the Head toggle is gone once the displayed card is not the panel card, and on views without a list', () => {
  const { T } = load()
  T.state.snap = { snapshotId: 'e:1', open: [item('a'), item('b')], resolved: [] }
  T.set({ selected: 'a' })
  const toggles = () => findAll(T.Head({ snap: T.state.snap }), (n) => n.props?.['data-rq'] === 'panel-toggle')
  T.openPanel('x', { itemId: 'a' })
  assert.equal(toggles().length, 1)
  T.set({ selected: 'b' })
  assert.equal(toggles().length, 0, 'another card is displayed: a toggle would do nothing')
  T.set({ selected: 'a', showRules: true })
  assert.equal(toggles().length, 0, 'the Rules view draws no panel')
  T.set({ showRules: false, snap: { snapshotId: 'e:2', open: [item('b')], resolved: [] }, selected: null })
  assert.equal(toggles().length, 0, 'the panel card left the queue')
})

test('Esc closes a panel that is open on the held view and leaves the overlay open', () => {
  const { T } = load()
  const held = item('h', { type: 'onhold' })
  T.state.snap = { snapshotId: 'e:1', open: [held], resolved: [] }
  T.set({ overlay: true, showHeld: true, selected: 'h' })
  T.openPanel('x', { itemId: 'h' })
  esc(T)
  assert.equal(T.state.panel.open, false)
  assert.equal(T.state.overlay, true)
  esc(T)
  assert.equal(T.state.overlay, false)
})

test('CSS: three columns with the panel, a pop-up over the overlay on a narrow screen, and a flex column for the diff', () => {
  const { T } = load()
  assert.match(T.CSS, /\.rq-with-panel\{grid-template-columns:[^;}]+ [^;}]+ [^;}]+\}/)
  const media = T.CSS.slice(T.CSS.indexOf('@media (max-width:820px)'))
  assert.ok(!media.includes('.rq-with-panel .rq-narrow{display:none}'), 'the list stays behind the pop-up')
  assert.match(media, /\.rq-with-panel \.rq-panel\{position:fixed;inset:54px 24px 24px;/)
  assert.match(T.CSS, /\.rq-diffview\{display:flex;flex-direction:column;min-height:0\}\.rq-diffview>\.gv\{flex:1;min-height:0\}/)
})
test('the panel can go full screen: the toggle keeps it full across a file switch, Esc leaves full first, close resets it', () => {
  const { T } = load()
  T.state.snap = { snapshotId: 'e:1', open: [item('a')], resolved: [] }
  T.set({ overlay: true, selected: 'a' })
  T.openPanel('x', { itemId: 'a', path: 'f1' })
  T.togglePanelFull()
  assert.equal(T.state.panel.full, true)
  T.registerPanelView('x', { title: 'X', Component: Comp })
  assert.match(T.PanelPane().props.className, /\brq-panel full\b/)
  T.openPanel('x', { itemId: 'a', path: 'f2' })
  assert.equal(T.state.panel.full, true, 'switching files keeps full screen')
  esc(T)
  assert.equal(T.state.panel.full, false)
  assert.equal(T.state.panel.open, true, 'the first Esc only leaves full screen')
  T.togglePanelFull()
  T.closePanel()
  assert.equal(T.state.panel.full, false)
  T.openPanel('x', { itemId: 'a' })
  assert.ok(!T.state.panel.full, 'a fresh open is not full')
  assert.match(T.CSS, /\.rq-panel\.full\{position:fixed;inset:54px 24px 24px;/)
})
test('CSS: the full-screen panel and the narrow pop-up keep the overlay margins, so their header buttons stay clear of the window controls', () => {
  const { T } = load()
  assert.doesNotMatch(T.CSS, /\.rq-panel\.full\{[^}]*inset:0/)
  const media = T.CSS.slice(T.CSS.indexOf('@media (max-width:820px)'))
  assert.match(media, /\.rq-with-panel \.rq-panel\{position:fixed;inset:54px 24px 24px;/)
  assert.doesNotMatch(media, /\.rq-with-panel \.rq-panel\{[^}]*inset:0/)
})
test('the full-screen toggle is the last (top-right) header button and draws a shrink icon when full, an expand icon otherwise', () => {
  const { T } = load()
  T.registerPanelView('x', { title: 'X', Component: Comp })
  T.openPanel('x', { itemId: 'a' })
  const last = (tree) => { const kids = findAll(tree, (n) => /\brq-panel-h\b/.test(n.props?.className ?? ''))[0].children; return kids[kids.length - 1] }
  let btn = last(T.PanelPane())
  assert.equal(btn.props['data-rq'], 'panel-full', 'the toggle is the rightmost control')
  assert.equal(findAll(btn, (n) => n.type === 'svg')[0].props['data-icon'], 'expand')
  T.togglePanelFull()
  btn = last(T.PanelPane())
  assert.equal(findAll(btn, (n) => n.type === 'svg')[0].props['data-icon'], 'shrink')
  assert.doesNotMatch(textOf(btn), /[⤡⤢]/, 'no text glyph, an svg icon')
})
