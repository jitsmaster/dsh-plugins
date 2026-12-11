import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClient, okJson, tick, el, findAll, textOf, source } from './client-todo-helpers.mjs'

// After a scan the PR chase listing opens in its own modal dialog (PrChaseDialog), so a long table never pushes the buttons of the
// "+ New todo" form out of sight. The dialog is as high as the screen at most and its body scrolls. The form tab keeps the Scan
// button, the stamp and a "Show listing" button.
const jobOf = (results) => ({ ok: true, job: { id: 1, state: 'done', message: 'Done', steps: results.map((r) => ({ ...r, status: 'done' })) } })
const row = (id, actions = [], over = {}) => ({ id, repo: 'CTnP-QA', title: 'T' + id, class: 'ApprovedMergeable', status: 's', next: 'n', actions, ...over })
const plain = (v) => JSON.parse(JSON.stringify(v))
const buttons = (tree) => findAll(tree, (n) => n.type === 'button')
const button = (tree, label) => buttons(tree).find((b) => textOf(b) === label)
const named = (tree, cls) => findAll(tree, (n) => n.props?.className === cls)[0]
const esc = (T) => T.overlayKey({ key: 'Escape', preventDefault() {}, target: {} })

function setup(rows, { scans } = {}) {
  let n = 0
  const c = loadClient({
    react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] },
    fetchImpl: async (u) => {
      if (/pr-chase\/start/.test(u)) return okJson(jobOf([{ prId: 1, kind: 'merge', result: 'merged', detail: 'abc1234' }]))
      n++
      return okJson({ ok: true, scannedAt: Date.now(), rows: scans ? scans(n) : rows })
    },
  })
  c.T.set({ todoForm: { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'chase' } })
  return c
}

test('a scan that finds PRs opens the listing dialog; a scan that finds none does not', async () => {
  const a = setup([row(1)])
  assert.equal(!!a.T.state.prChase.dialog, false)
  await a.T.loadPrChase(); await tick()
  assert.equal(a.T.state.prChase.dialog, true)
  const b = setup([])
  await b.T.loadPrChase(); await tick()
  assert.equal(!!b.T.state.prChase.dialog, false)
  assert.match(textOf(b.T.PrChasePanel()), /No active PRs of yours were found/)
})

test('the form tab holds no table: the listing is in the dialog, which the form renders', async () => {
  const { T } = setup([row(1, [{ kind: 'merge', label: 'Merge it' }])])
  await T.loadPrChase(); await tick()
  assert.equal(findAll(T.PrChasePanel(), (n) => n.type === 'table').length, 0)
  assert.equal(findAll(T.PrChasePanel(), (n) => n.type === 'input' && n.props.type === 'checkbox').length, 0)
  assert.equal(findAll(T.TodoForm(), (n) => n.type === T.PrChaseDialog).length, 1)
  assert.equal(findAll(T.PrChaseDialog(), (n) => n.type === 'table').length, 1)
})

test('the dialog is null until a scan opened it', () => {
  const { T } = setup([row(1)])
  assert.equal(T.PrChaseDialog(), null)
})

test('the dialog is a modal: backdrop, role dialog, wide, scrolling body, footer with Scan again, Confirm and Close', async () => {
  const { T } = setup([row(1, [{ kind: 'merge', label: 'Merge it' }])])
  await T.loadPrChase(); await tick()
  const tree = T.PrChaseDialog()
  assert.match(tree.props.className, /rq-modal-back/)
  const dlg = findAll(tree, (n) => n.props?.role === 'dialog')[0]
  assert.ok(dlg); assert.equal(dlg.props['aria-modal'], 'true'); assert.match(dlg.props.className, /\brq-modal\b/); assert.match(dlg.props.className, /\bwide\b/)
  const body = named(tree, 'rq-modal-b'); assert.ok(body, 'a body that scrolls')
  assert.equal(findAll(body, (n) => n.type === 'table').length, 1)
  assert.equal(findAll(body, (n) => n.type === 'input' && n.props.type === 'checkbox').length, 1)
  const foot = named(tree, 'rq-modal-f'); assert.ok(foot)
  assert.deepEqual(buttons(foot).map(textOf).sort(), ['Close', 'Confirm', 'Scan again'])
  assert.match(textOf(named(tree, 'rq-modal-h')), /pull requests/i)
})

test('the dialog footer shows the summary of the ticks and Confirm follows them', async () => {
  const { T } = setup([row(1, [{ kind: 'merge', label: 'Merge it' }])])
  await T.loadPrChase(); await tick()
  assert.equal(button(named(T.PrChaseDialog(), 'rq-modal-f'), 'Confirm').props.disabled, true)
  T.tickPrChase(1, 'merge', true)
  const foot = named(T.PrChaseDialog(), 'rq-modal-f')
  assert.match(textOf(foot), /merge 1 PR/)
  assert.equal(button(foot, 'Confirm').props.disabled, false)
})

test('Close closes only the dialog: the form, the rows and the ticks stay; "Show listing" brings it back', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick(); T.tickPrChase(1, 'merge', true)
  assert.equal(button(T.PrChasePanel(), 'Show listing'), undefined, 'not offered while the dialog is open')
  button(named(T.PrChaseDialog(), 'rq-modal-f'), 'Close').props.onClick()
  assert.equal(T.state.prChase.dialog, false); assert.equal(T.PrChaseDialog(), null)
  assert.equal(T.state.todoForm.open, true); assert.equal(T.state.prChase.rows.length, 1)
  assert.deepEqual(plain(T.state.prChase.ticks), { '1|merge|': true })
  const show = button(T.PrChasePanel(), 'Show listing'); assert.ok(show)
  show.props.onClick()
  assert.equal(T.state.prChase.dialog, true)
})

test('a press on the backdrop closes the dialog, a press inside it does not', async () => {
  const { T } = setup([row(1)])
  await T.loadPrChase(); await tick()
  const back = T.PrChaseDialog()
  const inside = {}; back.props.onMouseDown({ target: inside, currentTarget: back })
  assert.equal(T.state.prChase.dialog, true)
  back.props.onMouseDown({ target: back, currentTarget: back })
  assert.equal(T.state.prChase.dialog, false)
})

test('Esc closes the dialog first, then the form', async () => {
  const { T } = setup([row(1)])
  await T.loadPrChase(); await tick()
  esc(T)
  assert.equal(T.state.prChase.dialog, false); assert.equal(T.state.todoForm.open, true)
  esc(T)
  assert.equal(T.state.todoForm.open, false)
})

test('while an action runs the dialog can still be closed (Close, backdrop, Esc), and Confirm and Scan again are locked', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  T.set({ prChase: { ...T.state.prChase, running: true } })
  const foot = named(T.PrChaseDialog(), 'rq-modal-f')
  assert.notEqual(button(foot, 'Close').props.disabled, true)
  assert.equal(button(foot, 'Scan again').props.disabled, true)
  assert.equal(button(foot, 'Working…').props.disabled, true)
  const back = T.PrChaseDialog(); back.props.onMouseDown({ target: back, currentTarget: back })
  assert.equal(T.state.prChase.dialog, false, 'the backdrop closes it')
  assert.equal(T.state.prChase.running, true, 'the job keeps running')
  T.showPrChaseDialog()
  assert.equal(T.state.prChase.dialog, true)
  esc(T)
  assert.equal(T.state.prChase.dialog, false); assert.equal(T.state.todoForm.open, true)
})

test('with the dialog closed during a job the form pane shows the live message and "Show listing" stays usable', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  T.set({ prChase: { ...T.state.prChase, running: true, job: { id: 1, state: 'running', message: 'PR 1: merging (1 of 1)…', steps: [{ prId: 1, kind: 'merge', status: 'running' }] } } })
  assert.equal(findAll(T.PrChasePanel(), (n) => n.props?.['data-rq'] === 'chase-live-form').length, 0, 'the dialog is open: its footer carries the message')
  T.closePrChaseDialog()
  const live = findAll(T.PrChasePanel(), (n) => n.props?.['data-rq'] === 'chase-live-form')[0]
  assert.ok(live); assert.match(textOf(live), /PR 1: merging/)
  const show = button(T.PrChasePanel(), 'Show listing'); assert.ok(show)
  assert.notEqual(show.props.disabled, true)
  show.props.onClick()
  assert.equal(T.state.prChase.dialog, true)
})

test('the footer shows the live job message while running; ticked items turn into status text, others keep their checkbox', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }]), row(2, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  T.set({ prChase: { ...T.state.prChase, running: true, job: { id: 1, state: 'running', message: 'PR 1: merging (1 of 1)…', steps: [{ prId: 1, kind: 'merge', status: 'running' }] } } })
  const live = findAll(T.PrChaseDialog(), (n) => n.props?.['data-rq'] === 'chase-live')[0]
  assert.match(textOf(live), /PR 1: merging/)
  const statuses = findAll(T.PrChaseDialog(), (n) => n.props?.['data-rq'] === 'chase-status')
  assert.equal(statuses.length, 1); assert.match(textOf(statuses[0]), /Merge: Working on it/)
  const boxes = findAll(T.PrChaseDialog(), (n) => n.type === 'input' && n.props.type === 'checkbox')
  assert.equal(boxes.length, 1, 'only the untouched PR 2 keeps a checkbox')
})

test('a failed result turns back into a usable checkbox with the failure text; a finished one stays status text', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }]), row(2, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  T.set({ prChase: { ...T.state.prChase, results: { '1|merge|': { result: 'merge-rejected', detail: 'conflicts' }, '2|merge|': { result: 'merged', detail: 'abc' } } } })
  const tree = T.PrChaseDialog()
  assert.equal(findAll(tree, (n) => n.type === 'input' && n.props.type === 'checkbox').length, 1)
  assert.equal(findAll(tree, (n) => n.props?.['data-rq'] === 'chase-status').length, 1)
  assert.match(findAll(tree, (n) => n.props?.className === 'rq-chase-result').map(textOf).join(' '), /Not merged \(conflicts\)/)
})
test('Scan again inside the dialog re-scans and keeps the dialog; a scan with no PRs left closes it', async () => {
  const { T } = setup(undefined, { scans: (n) => (n === 1 ? [row(1)] : []) })
  await T.loadPrChase(); await tick()
  assert.equal(T.state.prChase.dialog, true)
  button(named(T.PrChaseDialog(), 'rq-modal-f'), 'Scan again').props.onClick({ type: 'click' })
  await tick()
  assert.equal(T.state.prChase.rows.length, 0); assert.equal(T.state.prChase.dialog, false)
})

test('a failed scan leaves an open dialog as it is and shows the error in it', async () => {
  let fail = false
  const c = loadClient({ react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] }, fetchImpl: async () => (fail ? okJson({ ok: false, error: 'scan-failed' }, 409) : okJson({ ok: true, scannedAt: 1, rows: [row(1)] })) })
  const { T } = c
  T.set({ todoForm: { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'chase' } })
  await T.loadPrChase(); await tick()
  fail = true
  await T.loadPrChase(); await tick()
  assert.equal(T.state.prChase.dialog, true); assert.equal(T.state.prChase.rows.length, 1)
  assert.match(textOf(named(T.PrChaseDialog(), 'rq-modal-b')), /scan failed/)
})

test('after Confirm the re-scan keeps the dialog open even when the merged PR is gone, with its result listed', async () => {
  const { T } = setup(undefined, { scans: (n) => (n === 1 ? [row(1, [{ kind: 'merge', label: 'Merge now' }])] : []) })
  await T.loadPrChase(); await tick(); T.tickPrChase(1, 'merge', true)
  await T.runPrChase(); await tick()
  assert.equal(T.state.prChase.rows.length, 0)
  assert.equal(T.state.prChase.dialog, true)
  assert.match(textOf(named(T.PrChaseDialog(), 'rq-chase-results')), /Merged/)
})

test('the dialog is rendered only inside the PR chase form', async () => {
  const { T } = setup([row(1)])
  await T.loadPrChase(); await tick()
  T.set({ todoForm: { ...T.state.todoForm, mode: 'new' } })
  assert.equal(findAll(T.TodoForm(), (n) => n.type === T.PrChaseDialog).length, 0)
})

// ---- review findings: a stale flag, focus, reopening ------------------------------------------------------------------------------

test('closing the form or switching tab closes the dialog flag too, so no invisible dialog swallows the keys', async () => {
  const a = setup([row(1)])
  await a.T.loadPrChase(); await tick()
  a.T.closeTodoForm()
  assert.equal(a.T.state.prChase.dialog, false)
  const b = setup([row(1)])
  await b.T.loadPrChase(); await tick()
  b.T.setTodoMode('new')
  assert.equal(b.T.state.prChase.dialog, false)
})

test('a scan that returns after the form was closed or left for another tab does not open the dialog', async () => {
  for (const leave of [(T) => T.closeTodoForm(), (T) => T.setTodoMode('followup')]) {
    let release
    const gate = new Promise((r) => { release = r })
    const c = loadClient({ react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] }, fetchImpl: async () => { await gate; return okJson({ ok: true, scannedAt: 1, rows: [row(1)] }) } })
    const { T } = c
    T.set({ todoForm: { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'chase' } })
    const scan = T.loadPrChase()
    leave(T)
    release(); await scan; await tick()
    assert.equal(T.state.prChase.rows.length, 1)
    assert.equal(T.state.prChase.dialog, false)
  }
})

test('Show listing and showPrChaseDialog work when only results are left (a re-scan found no PRs)', async () => {
  const { T } = setup(undefined, { scans: (n) => (n === 1 ? [row(1, [{ kind: 'merge', label: 'Merge now' }])] : []) })
  await T.loadPrChase(); await tick(); T.tickPrChase(1, 'merge', true)
  await T.runPrChase(); await tick()
  T.closePrChaseDialog()
  assert.equal(T.state.prChase.rows.length, 0)
  assert.ok(button(T.PrChasePanel(), 'Show listing'), 'offered while results exist')
  T.showPrChaseDialog()
  assert.equal(T.state.prChase.dialog, true)
  assert.match(textOf(named(T.PrChaseDialog(), 'rq-chase-results')), /Merged/)
})

test('showPrChaseDialog does nothing when there are neither rows nor results', () => {
  const { T } = setup([])
  T.showPrChaseDialog()
  assert.equal(!!T.state.prChase.dialog, false)
})

function loadFocus(doc) {
  const effects = []
  const c = loadClient({ globals: { document: doc }, react: { createElement: el, useEffect: (fn) => { effects.push(fn) }, useState: () => [0, () => {}] }, fetchImpl: async () => okJson({ ok: true, scannedAt: 1, rows: [row(1)] }) })
  c.T.set({ todoForm: { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'chase' } })
  return { T: c.T, effects }
}

test('the dialog takes the focus on open, makes the form behind it inert, and undoes both on close', async () => {
  const focusable = { focused: 0, focus() { this.focused++ } }, opener = { focused: 0, focus() { this.focused++ } }
  const tabs = { inert: false }, panel = { inert: false }
  const back = { inert: false }
  const form = { children: [tabs, panel, back] }
  back.parentElement = form
  const root = { querySelectorAll: () => [focusable], parentElement: back }
  const asked = []
  const doc = { activeElement: opener, querySelector: (s) => { asked.push(s); return root } }
  const { T, effects } = loadFocus(doc)
  await T.loadPrChase(); await tick()
  const host = findAll(T.PrChaseDialog(), (n) => typeof n.type === 'function' && n.type.name === 'DialogFocus')[0]
  assert.ok(host, 'PrChaseDialog mounts a DialogFocus')
  host.type(host.props)
  const cleanup = effects[effects.length - 1]()
  assert.match(asked[asked.length - 1], /chase-dialog/)
  assert.equal(focusable.focused, 1)
  assert.equal(tabs.inert, true); assert.equal(panel.inert, true); assert.equal(back.inert, false, 'the dialog itself stays usable')
  cleanup()
  assert.equal(opener.focused, 1)
  assert.equal(tabs.inert, false); assert.equal(panel.inert, false)
})

test('the form behind keeps an inert it already had; a detached opener hands the focus to the form panel instead', async () => {
  const focusable = { focused: 0, focus() { this.focused++ } }
  const opener = { focused: 0, isConnected: false, focus() { this.focused++ } }
  const fallback = { focused: 0, focus() { this.focused++ } }
  const already = { inert: true }, tabs = { inert: false }, back = { inert: false }
  back.parentElement = { children: [already, tabs, back] }
  const root = { querySelectorAll: () => [focusable], parentElement: back }
  const doc = { activeElement: opener, querySelector: (s) => (/chase-dialog/.test(s) ? root : /chase-show/.test(s) ? fallback : null) }
  const { T, effects } = loadFocus(doc)
  await T.loadPrChase(); await tick()
  const host = findAll(T.PrChaseDialog(), (n) => typeof n.type === 'function' && n.type.name === 'DialogFocus')[0]
  host.type(host.props)
  const cleanup = effects[effects.length - 1]()
  cleanup()
  assert.equal(already.inert, true, 'an element that was inert before stays inert')
  assert.equal(tabs.inert, false)
  assert.equal(opener.focused, 0, 'a detached opener is not focused')
  assert.equal(fallback.focused, 1, 'the focus goes to the form panel instead')
})

test('when focus had dropped to the page body, closing hands the focus to the Show listing button', async () => {
  const focusable = { focus() {} }
  const body = { focused: 0, focus() { this.focused++ } }, show = { focused: 0, focus() { this.focused++ } }
  const root = { querySelectorAll: () => [focusable], parentElement: { parentElement: { children: [] } } }
  const doc = { body, activeElement: body, querySelector: (s) => (/chase-dialog/.test(s) ? root : /chase-show/.test(s) ? show : null) }
  const { T, effects } = loadFocus(doc)
  await T.loadPrChase(); await tick()
  const host = findAll(T.PrChaseDialog(), (n) => typeof n.type === 'function' && n.type.name === 'DialogFocus')[0]
  host.type(host.props)
  effects[effects.length - 1]()()
  assert.equal(body.focused, 0); assert.equal(show.focused, 1)
})

test('Show listing carries the hook the focus fallback looks for', async () => {
  const { T } = setup([row(1)])
  await T.loadPrChase(); await tick(); T.closePrChaseDialog()
  assert.equal(button(T.PrChasePanel(), 'Show listing').props['data-rq'], 'chase-show')
})

test('Close pressed while "Scan again" runs in the dialog keeps it closed when the scan returns', async () => {
  let n = 0, release
  const gate = new Promise((r) => { release = r })
  const c = loadClient({ react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] }, fetchImpl: async () => { n++; if (n === 2) await gate; return okJson({ ok: true, scannedAt: n, rows: [row(1)] }) } })
  const { T } = c
  T.set({ todoForm: { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'chase' } })
  await T.loadPrChase(); await tick()
  const again = T.loadPrChase()
  T.closePrChaseDialog()
  release(); await again; await tick()
  assert.equal(T.state.prChase.rows.length, 1)
  assert.equal(T.state.prChase.dialog, false)
})

test('the dialog header shows no count when only results are left', async () => {
  const { T } = setup(undefined, { scans: (k) => (k === 1 ? [row(1, [{ kind: 'merge', label: 'Merge now' }])] : []) })
  await T.loadPrChase(); await tick(); T.tickPrChase(1, 'merge', true)
  await T.runPrChase(); await tick()
  assert.doesNotMatch(textOf(named(T.PrChaseDialog(), 'rq-modal-h')), /\(0\)/)
})

test('closing the overlay closes the listing dialog flag too, so it is not back on reopen', async () => {
  const { T } = setup([row(1)])
  await T.loadPrChase(); await tick()
  assert.equal(T.state.prChase.dialog, true)
  T.setOverlay(false)
  assert.equal(T.state.prChase.dialog, false)
})

test('the error shows once: in the dialog while it is open, in the form panel only after it is closed', async () => {
  let fail = false
  const c = loadClient({ react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] }, fetchImpl: async () => (fail ? okJson({ ok: false, error: 'scan-failed' }, 409) : okJson({ ok: true, scannedAt: 1, rows: [row(1)] })) })
  const { T } = c
  T.set({ todoForm: { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'chase' } })
  await T.loadPrChase(); await tick()
  fail = true
  await T.loadPrChase(); await tick()
  assert.equal(findAll(T.PrChasePanel(), (n) => n.props?.className === 'rq-err').length, 0, 'not behind the open dialog')
  T.closePrChaseDialog()
  assert.equal(findAll(T.PrChasePanel(), (n) => n.props?.className === 'rq-err').length, 1)
})

// ---- the form pane shows how many PRs were found and a summary by class ---------------------------------------------------------------

const summaryOf = (T) => named(T.PrChasePanel(), 'rq-chase-summary')

test('after a scan the form pane says how many PRs were found and breaks them down by class', async () => {
  const rows = [row(1, [], { class: 'HumanMissing' }), row(2, [], { class: 'HumanMissing' }), row(3, [], { class: 'ApprovedMergeable' }), row(4, [], { class: 'HasConflicts' }), row(5, [], { class: 'CiPending' })]
  const { T } = setup(rows)
  await T.loadPrChase(); await tick()
  const found = named(T.PrChasePanel(), 'rq-chase-found'); assert.ok(found, 'a found line')
  assert.match(textOf(found), /5 PRs found/)
  const text = textOf(summaryOf(T))
  assert.match(text, /2 waiting for a reviewer/)
  assert.match(text, /1 ready to merge/)
  assert.match(text, /1 with merge conflicts/)
  assert.match(text, /1 waiting for CI/)
})

test('one PR reads "1 PR found"; the summary lists only classes that occur', async () => {
  const { T } = setup([row(7, [], { class: 'Draft' })])
  await T.loadPrChase(); await tick()
  assert.match(textOf(named(T.PrChasePanel(), 'rq-chase-found')), /^1 PR found$/)
  const text = textOf(summaryOf(T))
  assert.match(text, /1 in draft/)
  assert.doesNotMatch(text, /ready to merge|conflicts/)
})

test('an unknown or hostile class is counted as other and never shown raw', async () => {
  const { T } = setup([row(1, [], { class: '<img src=x>' }), row(2, [], { class: undefined })])
  await T.loadPrChase(); await tick()
  const text = textOf(summaryOf(T))
  assert.match(text, /2 other/)
  assert.doesNotMatch(text, /img/)
})

test('the summary says how many PRs offer an action', async () => {
  const { T } = setup([row(1, [{ kind: 'merge', label: 'Merge now' }], { class: 'ApprovedMergeable' }), row(2, [], { class: 'Draft' }), row(3, [{ kind: 'address' }], { class: 'HasConflicts' })])
  await T.loadPrChase(); await tick()
  assert.match(textOf(named(T.PrChasePanel(), 'rq-chase-found')), /3 PRs found, 2 with an action to take/)
})

test('no found line or summary before a scan, or when a scan found nothing', async () => {
  const a = setup([row(1)])
  assert.equal(named(a.T.PrChasePanel(), 'rq-chase-found'), undefined)
  assert.equal(summaryOf(a.T), undefined)
  const b = setup([])
  await b.T.loadPrChase(); await tick()
  assert.equal(named(b.T.PrChasePanel(), 'rq-chase-found'), undefined)
  assert.equal(summaryOf(b.T), undefined)
  assert.match(textOf(b.T.PrChasePanel()), /No active PRs of yours were found/)
})

test('the found line and summary stay visible while the dialog is open and follow a re-scan', async () => {
  const { T } = setup(undefined, { scans: (n) => (n === 1 ? [row(1), row(2)] : [row(1)]) })
  await T.loadPrChase(); await tick()
  assert.equal(T.state.prChase.dialog, true)
  assert.match(textOf(named(T.PrChasePanel(), 'rq-chase-found')), /2 PRs found/)
  await T.loadPrChase(); await tick()
  assert.match(textOf(named(T.PrChasePanel(), 'rq-chase-found')), /1 PR found/)
})

test('the summary is in a fixed order, merges both mergeable classes, and counts prototype keys as other', async () => {
  const rows = [row(1, [], { class: 'Draft' }), row(2, [], { class: 'ForceMergeCandidate' }), row(3, [], { class: 'ApprovedMergeable' }), row(4, [], { class: 'constructor' }), row(5, [], { class: '__proto__' }), row(6, [], { class: 'HumanMissing' })]
  const { T } = setup(rows)
  await T.loadPrChase(); await tick()
  assert.equal(textOf(summaryOf(T)), '1 waiting for a reviewer, 2 ready to merge, 1 in draft, 2 other')
})

test('drift guard: every class pr-chase.js can return has a label, so the summary always adds up to the PRs found', async () => {
  const { readFile } = await import('node:fs/promises')
  const src = await readFile(new URL('../pr-chase.js', import.meta.url), 'utf8')
  const classify = src.slice(src.indexOf('export function classify'), src.indexOf('export function statusText'))
  const classes = [...new Set([...classify.matchAll(/return '([A-Za-z]+)'/g)].map((m) => m[1]))].filter((c) => c !== 'Other')
  assert.ok(classes.length >= 8, 'found the classes of classify()')
  const { T } = setup([])
  for (const cls of classes) {
    const c = T.chaseCounts([{ class: cls }])
    assert.equal(c.parts.length, 1); assert.doesNotMatch(c.parts[0], /other/, cls + ' has no label in the client')
  }
  const rows = classes.map((cls) => ({ class: cls })).concat([{ class: 'Other' }, {}])
  const total = T.chaseCounts(rows).parts.reduce((n, p) => n + Number.parseInt(p, 10), 0)
  assert.equal(total, rows.length, 'no PR is dropped from the summary')
})

test('chaseCounts survives malformed rows: undefined, a non-array, null entries, a string in place of actions', () => {
  const { T } = setup([])
  assert.deepEqual(plain(T.chaseCounts(undefined)), { found: 0, withAction: 0, parts: [] })
  assert.deepEqual(plain(T.chaseCounts('nope')), { found: 0, withAction: 0, parts: [] })
  assert.deepEqual(plain(T.chaseCounts([])), { found: 0, withAction: 0, parts: [] })
  const c = T.chaseCounts([null, { class: 'Draft', actions: 'merge' }, { class: 'Draft', actions: [{ kind: 'merge' }] }])
  assert.equal(c.found, 3); assert.equal(c.withAction, 1)
  assert.deepEqual(plain(c.parts), ['2 in draft', '1 other'])
})

test('a scan that returns a malformed rows value does not break the form pane', async () => {
  const { T } = setup(undefined, { scans: () => [null, { class: 'Draft' }] })
  await T.loadPrChase(); await tick()
  assert.match(textOf(T.PrChasePanel()), /2 PRs found/)
})

test('css: the summary lines are styled', () => {
  assert.match(source, /\.rq-chase-found\{/)
  assert.match(source, /\.rq-chase-summary\{/)
})

// ---- layout: never taller than the screen, the body scrolls -----------------------------------------------------------------------

const rule = (selector) => { const m = source.match(new RegExp('(?:^|[+"}\\s])' + selector.replace(/[.]/g, '\\.') + '\\{([^}]*)\\}')); return m ? m[1] : '' }

test('css: the modal is at most as high as the screen and only its body scrolls', () => {
  const back = rule('.rq-modal-back'), modal = rule('.rq-modal'), body = rule('.rq-modal-b'), wide = rule('.rq-modal.wide')
  assert.match(back, /position:fixed/); assert.match(back, /inset:0/); assert.match(back, /padding:24px/)
  assert.match(modal, /max-height:100%/); assert.match(modal, /overflow:hidden/); assert.match(modal, /flex-direction:column/)
  assert.match(body, /overflow:auto/); assert.match(body, /min-height:0/, 'a flex child must be allowed to shrink for its scrollbar to appear')
  assert.match(wide, /width:min\(\d+px,100%\)/)
})

test('a row with a PR session shows Open session; a row without one does not; it needs a host that can open sessions', async () => {
  const { T } = setup([row(1, [], { sessionId: 's-1' }), row(2, [])])
  await T.loadPrChase(); await tick()
  const links = (tree) => findAll(tree, (n) => n.props?.['data-rq'] === 'chase-open-session')
  assert.equal(links(T.PrChaseDialog()).length, 0, 'no host opener, no link')
  const opened = []
  T.setHostOpen((id) => { opened.push(id) })
  const found = links(T.PrChaseDialog())
  assert.equal(found.length, 1)
  assert.match(textOf(found[0]), /Open session/)
  found[0].props.onClick(); await tick()
  assert.deepEqual(opened, ['s-1'])
  assert.equal(!!T.state.prChase.dialog, false, 'the listing closes when the session opens')
})

test('openChaseSession ignores a row with no usable session id', async () => {
  const { T } = setup([row(1)])
  const opened = []; T.setHostOpen((id) => { opened.push(id) })
  T.openChaseSession({ id: 1 }); T.openChaseSession({ id: 1, sessionId: '' }); T.openChaseSession(undefined)
  assert.deepEqual(opened, [])
})

test('the new-session action is ticked, sent as id and kind only, and summarised', async () => {
  const sent = []
  const c = loadClient({ react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] }, fetchImpl: async (u, o) => { if (/pr-chase\/start/.test(u)) { sent.push(JSON.parse(o.body)); return okJson(jobOf([{ prId: 4, kind: 'new-session', result: 'session-queued' }])) } return okJson({ ok: true, scannedAt: 1, rows: [row(4, [{ kind: 'new-session', label: 'Create a session to handle this PR' }], { class: 'HasConflicts' })] }) } })
  const { T } = c
  T.set({ todoForm: { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'chase' } })
  await T.loadPrChase(); await tick()
  T.tickPrChase(4, 'new-session', true)
  assert.equal(T.prChaseSummary(T.state), 'create 1 session for PRs')
  await T.runPrChase(); await tick()
  assert.deepEqual(sent, [{ actions: [{ prId: 4, kind: 'new-session' }] }])
  assert.equal(T.state.prChase.results['4|new-session|'].result, 'session-queued')
})

// ---- actioned actions: an action that was already taken is shown as such, cannot be ticked, and is never sent again ----
const AT = Date.UTC(2026, 11, 10, 18, 30)
const doneAct = (kind = 'merge', over = {}) => ({ kind, label: 'Merge it', actioned: { at: AT }, ...over })

test('an actioned action shows a disabled, unchecked checkbox and an "Actioned" note; the others stay tickable', async () => {
  const { T } = setup([row(1, [doneAct('merge'), { kind: 'dm', reviewer: 'a@b.com', label: 'DM A' }])])
  await T.loadPrChase(); await tick()
  const boxes = findAll(T.PrChaseDialog(), (n) => n.type === 'input' && n.props.type === 'checkbox')
  assert.equal(boxes.length, 2)
  assert.equal(boxes[0].props.disabled, true); assert.equal(boxes[0].props.checked, false)
  assert.equal(boxes[1].props.disabled, false)
  const labels = findAll(T.PrChaseDialog(), (n) => n.type === 'label')
  assert.match(textOf(labels[0]), /Actioned/); assert.doesNotMatch(textOf(labels[1]), /Actioned/)
  assert.ok(textOf(labels[0]).includes(new Date(AT).toLocaleString()), 'the time is shown')
})

test('an actioned action with a missing or invalid time still shows "Actioned", without a time and without throwing', async () => {
  for (const at of [undefined, 'x', NaN, 1e20]) {
    const { T } = setup([row(1, [doneAct('merge', { actioned: { at } })])])
    await T.loadPrChase(); await tick()
    const labels = findAll(T.PrChaseDialog(), (n) => n.type === 'label')
    assert.match(textOf(labels[0]), /Actioned/, String(at))
    assert.ok(!/Invalid Date/.test(textOf(labels[0])), String(at))
  }
})

test('an actioned action cannot be ticked, even by a direct call, and never reaches the Confirm body or its summary', async () => {
  const { T } = setup([row(1, [doneAct('merge')])])
  await T.loadPrChase(); await tick()
  T.tickPrChase(1, 'merge', true)
  assert.deepEqual(plain(T.state.prChase.ticks), {})
  T.set({ prChase: { ...T.state.prChase, ticks: { '1|merge|': true } } }) // a stale tick key from before it was actioned
  assert.deepEqual(plain(T.prChaseBody(T.state).actions), [])
  assert.equal(T.prChaseSummary(T.state), '')
  assert.equal(button(named(T.PrChaseDialog(), 'rq-modal-f'), 'Confirm').props.disabled, true)
})

test('a row whose actions are all actioned does not count as "with an action to take"', () => {
  const { T } = setup([])
  const c = T.chaseCounts([row(1, [doneAct()]), row(2, [doneAct(), { kind: 'dm', reviewer: 'a@b.com' }]), row(3, [{ kind: 'merge' }]), row(4, [])])
  assert.equal(c.found, 4); assert.equal(c.withAction, 2)
})

test('the "already-actioned" result has its own words', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  T.set({ prChase: { ...T.state.prChase, results: { '1|merge|': { result: 'already-actioned' } } } })
  assert.match(textOf(T.PrChaseDialog()), /Already actioned/)
})

test('the actioned flag arrives with each rescan, so it survives "Scan again" and is gone when the server drops it', async () => {
  const { T } = setup(undefined, { scans: (n) => (n < 3 ? [row(1, [doneAct()])] : [row(1, [{ kind: 'merge', label: 'Merge it' }])]) })
  await T.loadPrChase(); await tick(); await T.loadPrChase(); await tick()
  assert.equal(findAll(T.PrChaseDialog(), (n) => n.type === 'input' && n.props.type === 'checkbox')[0].props.disabled, true)
  await T.loadPrChase(); await tick()
  assert.equal(findAll(T.PrChaseDialog(), (n) => n.type === 'input' && n.props.type === 'checkbox')[0].props.disabled, false)
})

// ---- prominent job status: a banner with the live message, progress, elapsed time and the event log; polled often ----
const liveJob = (over = {}) => ({ id: 1, state: 'running', message: 'PR 2: merging (2 of 3)…', startedAt: 1_000_000, now: 1_012_000, events: [{ at: 1_000_000, text: 'Re-scanning your PRs before acting' }, { at: 1_003_000, text: 'PR 1: sending the DM to Laska (1 of 3)' }, { at: 1_008_000, text: 'PR 1 DM: done' }, { at: 1_009_000, text: 'PR 2: merging (2 of 3)' }], steps: [{ prId: 1, kind: 'merge', status: 'done', result: 'merged' }, { prId: 2, kind: 'merge', status: 'running' }, { prId: 3, kind: 'merge', status: 'pending' }], ...over })
const banners = (tree) => findAll(tree, (n) => n.props?.['data-rq'] === 'chase-banner')

test('banner: while a job runs the dialog shows a banner outside the scrolling body with message, progress, elapsed time and the log', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  T.set({ prChase: { ...T.state.prChase, running: true, job: liveJob() } })
  const tree = T.PrChaseDialog()
  const b = banners(tree); assert.equal(b.length, 1)
  assert.equal(banners(named(tree, 'rq-modal-b')).length, 0, 'not inside the body that scrolls away')
  const text = textOf(b[0])
  assert.match(text, /PR 2: merging \(2 of 3\)/); assert.match(text, /1 of 3 done/); assert.match(text, /12 s/)
  assert.match(text, /Re-scanning your PRs before acting/); assert.match(text, /PR 1 DM: done/)
  assert.match(text, /\+3 s/, 'event offsets from the job start')
  assert.equal(findAll(b[0], (n) => n.props?.['data-rq'] === 'chase-bar')[0].props['aria-valuenow'], 33)
  assert.equal(findAll(b[0], (n) => /\brq-chase-spin\b/.test(n.props?.className || '')).length, 1, 'a spinner while running')
})

test('banner: a minute and more reads as minutes; a missing or odd clock shows no time, never NaN', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  T.set({ prChase: { ...T.state.prChase, running: true, job: liveJob({ now: 1_000_000 + 65_000 }) } })
  assert.match(textOf(banners(T.PrChaseDialog())[0]), /1 min 5 s/)
  for (const over of [{ now: undefined }, { startedAt: 'x' }, { now: 5 }, { events: undefined }, { steps: undefined }]) {
    T.set({ prChase: { ...T.state.prChase, running: true, job: liveJob(over) } })
    const text = textOf(banners(T.PrChaseDialog())[0]); assert.ok(!/NaN|undefined|Invalid/.test(text), JSON.stringify(over) + ' ' + text)
  }
})

test('banner: only the newest events are listed, ADO text stays text, and a finished job keeps its log without the spinner', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  const events = Array.from({ length: 30 }, (_, i) => ({ at: 1_000_000 + i * 1000, text: i === 29 ? '<img src=x onerror=1>' : 'event ' + i }))
  T.set({ prChase: { ...T.state.prChase, running: false, job: liveJob({ state: 'done', message: 'Done', events }) } })
  const b = banners(T.PrChaseDialog())[0]
  const items = findAll(b, (n) => n.props?.['data-rq'] === 'chase-event')
  assert.ok(items.length <= 8 && items.length >= 5, String(items.length)); assert.match(textOf(items.at(-1)), /<img src=x onerror=1>/)
  assert.equal(findAll(b, (n) => n.type === 'img').length, 0)
  assert.doesNotMatch(textOf(b), /event 0\b/)
  assert.equal(findAll(b, (n) => /\brq-chase-spin\b/.test(n.props?.className || '')).length, 0)
  assert.match(b.props.className, /\bend\b/)
})

test('banner: with the dialog closed the form pane carries it; with no job there is none; a manual scan clears the old one', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  assert.equal(banners(T.PrChaseDialog()).length, 0)
  T.set({ prChase: { ...T.state.prChase, running: true, job: liveJob() } })
  assert.equal(banners(T.PrChasePanel()).length, 0, 'the open dialog already has it')
  T.closePrChaseDialog()
  assert.equal(banners(T.PrChasePanel()).length, 1)
  T.set({ prChase: { ...T.state.prChase, running: false, job: liveJob({ state: 'done', message: 'Done' }) } })
  await T.loadPrChase(); await tick()
  assert.equal(T.state.prChase.job, undefined, 'a manual scan drops the finished job')
})

test('the job is polled at least twice a second, and the banner styles exist', () => {
  assert.ok(Number(source.match(/let chasePollMs = (\d+)/)[1]) <= 500)
  assert.match(source, /\.rq-chase-banner\{/); assert.match(source, /@keyframes rq-chase-spin/); assert.match(source, /prefers-reduced-motion/)
})

test('banner: a job that stopped with an error gets the error style, not the finished one; the progress bar has a name', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  T.set({ prChase: { ...T.state.prChase, running: false, job: liveJob({ state: 'done', error: 'no-pat', message: 'Stopped: no-pat' }) } })
  const b = banners(T.PrChaseDialog())[0]
  assert.match(b.props.className, /\berr\b/); assert.doesNotMatch(b.props.className, /\bend\b/)
  assert.ok(findAll(b, (n) => n.props?.['data-rq'] === 'chase-bar')[0].props['aria-label'])
  assert.match(source, /\.rq-chase-banner\.err\{/)
})

test('banner: inside the dialog the footer is the one live region; the form pane banner is the live one when the dialog is closed', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  T.set({ prChase: { ...T.state.prChase, running: true, job: liveJob() } })
  const live = (tree) => findAll(tree, (n) => n.props?.role === 'status')
  assert.equal(live(T.PrChaseDialog()).length, 1)
  T.closePrChaseDialog()
  assert.equal(live(T.PrChasePanel()).length, 1)
})

test('the connection-lost tolerance is time based (about 8 s), not a count that shrinks with a faster poll', () => {
  assert.match(source, /const chaseMaxMisses = Math\.ceil\(8000 \/ chasePollMs\)/)
  assert.ok(!/\+\+misses > 8\b/.test(source))
})
