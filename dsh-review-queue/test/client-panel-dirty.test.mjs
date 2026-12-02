// Unsaved edits in the right panel's editor: git-view reports them through onDirtyChange, and closing the panel, showing another file or selecting another card asks first.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadClient, need, el, findAll } from './client-todo-helpers.mjs'

const GV = { DiffPanel: function DiffPanel() { return null } }
const load = () => {
  const r = loadClient({ react: { createElement: el }, globals: { AbortController, AbortSignal }, requireImpl: (spec) => { if (spec === 'dsh-git-view/client') return GV; throw new Error('unexpected ' + spec) } })
  const asked = []
  r.win.confirmAnswer = false
  r.win.confirm = (m) => { asked.push(m); return r.win.confirmAnswer }
  return { ...r, asked }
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
