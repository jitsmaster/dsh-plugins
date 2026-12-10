import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClient, okJson, tick, el, findAll, textOf, source } from './client-todo-helpers.mjs'

// After a scan the PR chase listing opens in its own modal dialog (PrChaseDialog), so a long table never pushes the buttons of the
// "+ New todo" form out of sight. The dialog is as high as the screen at most and its body scrolls. The form tab keeps the Scan
// button, the stamp and a "Show listing" button.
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
      if (/pr-chase\/act/.test(u)) return okJson({ ok: true, results: [{ prId: 1, kind: 'merge', result: 'merged', detail: 'abc1234' }] })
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

test('while an action runs, Close, the backdrop and Esc do nothing', async () => {
  const { T } = setup([row(1, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  T.set({ prChase: { ...T.state.prChase, running: true } })
  assert.equal(button(named(T.PrChaseDialog(), 'rq-modal-f'), 'Close').props.disabled, true)
  const back = T.PrChaseDialog(); back.props.onMouseDown({ target: back, currentTarget: back })
  esc(T)
  assert.equal(T.state.prChase.dialog, true); assert.equal(T.state.todoForm.open, true)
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

// ---- layout: never taller than the screen, the body scrolls -----------------------------------------------------------------------

const rule = (selector) => { const m = source.match(new RegExp('(?:^|[+"}\\s])' + selector.replace(/[.]/g, '\\.') + '\\{([^}]*)\\}')); return m ? m[1] : '' }

test('css: the modal is at most as high as the screen and only its body scrolls', () => {
  const back = rule('.rq-modal-back'), modal = rule('.rq-modal'), body = rule('.rq-modal-b'), wide = rule('.rq-modal.wide')
  assert.match(back, /position:fixed/); assert.match(back, /inset:0/); assert.match(back, /padding:24px/)
  assert.match(modal, /max-height:100%/); assert.match(modal, /overflow:hidden/); assert.match(modal, /flex-direction:column/)
  assert.match(body, /overflow:auto/); assert.match(body, /min-height:0/, 'a flex child must be allowed to shrink for its scrollbar to appear')
  assert.match(wide, /width:min\(\d+px,100%\)/)
})
