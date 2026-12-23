import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClient, okJson, formOf, savedDraft, need, tick, el, findAll, textOf, deferred, source } from './client-todo-helpers.mjs'

// The PR chase tab of the "+ New todo" form: the third tab, its scan, the table, the ticks and the confirm. The server (pr-chase.js and pr-chase-run.js at the plugin root)
// decides what each row offers (row.actions); the client carries no eligibility rules and only shows them.
const jobOf = (results) => ({ ok: true, job: { id: 1, state: 'done', message: 'Done', steps: results.map((r) => ({ ...r, status: 'done' })) } })
const row = (id, actions = [], over = {}) => ({ id, repo: 'CTnP-QA', title: 'T' + id, class: 'ApprovedMergeable', status: 's', next: 'n', actions, ...over })
const plain = (v) => JSON.parse(JSON.stringify(v))

test('the tab is chase mode: setTodoMode("chase") keeps it in the draft and loads nothing else', async () => {
  const urls = []
  const { T, store } = loadClient({ fetchImpl: async (u) => { urls.push(u); return okJson({}) } })
  need(T, 'setTodoMode'); need(T, 'isChaseForm')
  T.setTodoMode('chase')
  assert.equal(formOf(T).mode, 'chase'); assert.equal(T.isChaseForm(T.state.todoForm), true)
  assert.equal(savedDraft(store)?.mode, 'chase')
  assert.ok(!urls.some((u) => /follow-up-sessions|workspaces|model-efforts/.test(u)), 'no dropdown data is fetched for chase')
})
test('an old or unknown draft mode is still New session; "followup" still works', () => {
  const { T } = loadClient({ stored: { 'dsh-review-queue.todoDraft': JSON.stringify({ text: '', open: true, mode: 'weird' }) } })
  assert.equal(formOf(T).mode, 'new')
  const f = loadClient({ stored: { 'dsh-review-queue.todoDraft': JSON.stringify({ text: '', open: true, mode: 'followup' }) } })
  assert.equal(formOf(f.T).mode, 'followup')
  const c = loadClient({ stored: { 'dsh-review-queue.todoDraft': JSON.stringify({ text: '', open: true, mode: 'chase' }) } })
  assert.equal(formOf(c.T).mode, 'chase')
})
test('loadPrChase posts the scan, stores the rows and the stamp; an error code becomes plain words', async () => {
  const { T } = loadClient({ fetchImpl: async () => okJson({ ok: true, scannedAt: 5, rows: [row(1)] }) })
  need(T, 'loadPrChase'); await T.loadPrChase(); await tick()
  assert.equal(T.state.prChase.rows.length, 1); assert.equal(T.state.prChase.scanning, false)
  assert.equal(T.state.prChase.scannedAt, 5)
  const bad = loadClient({ fetchImpl: async () => okJson({ ok: false, error: 'no-pat' }, 409) })
  await bad.T.loadPrChase(); await tick()
  assert.match(bad.T.state.prChase.error, /AZURE_DEVOPS_EXT_PAT/)
})
test('a scan on an old server (404) says to restart DSH', async () => {
  const { T } = loadClient({ fetchImpl: async () => okJson({ error: 'not-found' }, 404) })
  await T.loadPrChase(); await tick()
  assert.match(T.state.prChase.error, /Restart DSH/)
})
test('ticks build the confirm body: ids, kinds and the reviewer only, nothing else', async () => {
  const { T } = loadClient({ fetchImpl: async () => okJson({ ok: true, scannedAt: 1, rows: [row(1, [{ kind: 'merge' }]), row(2, [{ kind: 'dm', reviewer: 'a@b.com' }])] }) })
  await T.loadPrChase(); await tick()
  T.tickPrChase(1, 'merge', true); T.tickPrChase(2, 'dm', true, 'a@b.com')
  assert.deepEqual(JSON.parse(JSON.stringify(T.prChaseBody(T.state))), { actions: [{ prId: 1, kind: 'merge' }, { prId: 2, kind: 'dm', reviewer: 'a@b.com' }] })
  assert.equal(T.prChaseSummary(T.state), 'DM 1 reviewer, merge 1 PR')
})
test('a tick for an action the row does not offer is ignored', async () => {
  const { T } = loadClient({ fetchImpl: async () => okJson({ ok: true, scannedAt: 1, rows: [row(1, [])] }) })
  await T.loadPrChase(); await tick(); T.tickPrChase(1, 'merge', true)
  assert.deepEqual(plain(T.prChaseBody(T.state).actions), [])
})
test('runPrChase sends once, shows per-row results, clears the ticks, and re-scans', async () => {
  const posts = []
  const { T } = loadClient({ fetchImpl: async (u, o) => {
    if (o?.method === 'POST' && /pr-chase\/start/.test(u)) { posts.push(JSON.parse(o.body)); return okJson(jobOf([{ prId: 1, kind: 'merge', result: 'merged', detail: 'abc1234' }])) }
    return okJson({ ok: true, scannedAt: 1, rows: [row(1, [{ kind: 'merge' }])] })
  } })
  await T.loadPrChase(); await tick(); T.tickPrChase(1, 'merge', true)
  await T.runPrChase(); await tick()
  assert.equal(posts.length, 1)
  assert.equal(T.state.prChase.results['1|merge|'].result, 'merged')
  assert.deepEqual(plain(T.state.prChase.ticks), {})
})
test('a second Confirm while one runs sends nothing', async () => {
  let n = 0; let release; const gate = new Promise((r) => { release = r })
  const { T } = loadClient({ fetchImpl: async (u, o) => { if (/pr-chase\/start/.test(u)) { n++; await gate; return okJson(jobOf([])) } return okJson({ ok: true, scannedAt: 1, rows: [row(1, [{ kind: 'merge' }])] }) } })
  await T.loadPrChase(); await tick(); T.tickPrChase(1, 'merge', true)
  const a = T.runPrChase(); const b = T.runPrChase(); release(); await Promise.all([a, b]); assert.equal(n, 1)
})
test('Confirm with nothing ticked sends nothing', async () => {
  let n = 0
  const { T } = loadClient({ fetchImpl: async (u) => { if (/pr-chase\/start/.test(u)) n++; return okJson({ ok: true, scannedAt: 1, rows: [row(1)] }) } })
  await T.loadPrChase(); await tick(); await T.runPrChase(); assert.equal(n, 0)
})

// ---- extra: results are keyed, not indexed; ADO text is text; failures keep the ticks; the buttons lock -----------------------------

test('a result is shown on the right row when the server returns fewer results than actions (duplicates are skipped server-side)', async () => {
  const rows = [row(1, [{ kind: 'merge' }]), row(2, [{ kind: 'dm', reviewer: 'a@b.com' }]), row(3, [{ kind: 'address' }])]
  const { T } = loadClient({ react: { createElement: el }, fetchImpl: async (u) => {
    if (/pr-chase\/start/.test(u)) return okJson(jobOf([{ prId: 3, kind: 'address', result: 'prompted' }]))
    return okJson({ ok: true, scannedAt: 1, rows })
  } })
  T.set({ todoForm: { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'chase' } })
  await T.loadPrChase(); await tick()
  T.tickPrChase(1, 'merge', true); T.tickPrChase(2, 'dm', true, 'a@b.com'); T.tickPrChase(3, 'address', true)
  await T.runPrChase(); await tick()
  assert.deepEqual(Object.keys(plain(T.state.prChase.results)), ['3|address|'])
  const lines = findAll(T.PrChaseDialog(), (n) => n.props?.['data-rq'] === 'chase-status').map((n) => textOf(n))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /Prompt sent to the PR session/)
})
test('a dm result is keyed by its reviewer', async () => {
  const { T } = loadClient({ fetchImpl: async (u) => {
    if (/pr-chase\/start/.test(u)) return okJson(jobOf([{ prId: 2, kind: 'dm', reviewer: 'a@b.com', result: 'done' }, { prId: 2, kind: 'dm', reviewer: 'c@d.com', result: 'already-pinged' }]))
    return okJson({ ok: true, scannedAt: 1, rows: [row(2, [{ kind: 'dm', reviewer: 'a@b.com' }, { kind: 'dm', reviewer: 'c@d.com' }])] })
  } })
  await T.loadPrChase(); await tick(); T.tickPrChase(2, 'dm', true, 'a@b.com'); T.tickPrChase(2, 'dm', true, 'c@d.com')
  await T.runPrChase(); await tick()
  assert.equal(T.state.prChase.results['2|dm|a@b.com'].result, 'done')
  assert.equal(T.state.prChase.results['2|dm|c@d.com'].result, 'already-pinged')
})
test('after runPrChase fails with busy the ticks are kept and the error text is shown', async () => {
  const { T } = loadClient({ react: { createElement: el }, fetchImpl: async (u) => {
    if (/pr-chase\/start/.test(u)) return okJson({ ok: false, error: 'busy' }, 409)
    return okJson({ ok: true, scannedAt: 1, rows: [row(1, [{ kind: 'merge' }])] })
  } })
  await T.loadPrChase(); await tick(); T.tickPrChase(1, 'merge', true)
  await T.runPrChase(); await tick()
  assert.deepEqual(plain(T.state.prChase.ticks), { '1|merge|': true })
  assert.equal(T.state.prChase.running, false)
  assert.match(T.state.prChase.error, /still running/)
  assert.match(textOf(T.PrChasePanel()), /An action is still running/)
})
test('every documented error code has plain words', async () => {
  for (const [code, status, re] of [['scan-failed', 409, /scan failed/], ['unavailable', 409, /switched off/], ['too-many', 400, /30 at most/], ['bad-input', 400, /not valid/]]) {
    const { T } = loadClient({ fetchImpl: async () => okJson({ ok: false, error: code }, status) })
    await T.loadPrChase(); await tick()
    assert.match(T.state.prChase.error, re, code)
  }
})
test('a network failure of the scan or the action says so and unlocks', async () => {
  const { T } = loadClient({ fetchImpl: async () => { throw new Error('down') } })
  await T.loadPrChase(); assert.equal(T.state.prChase.scanning, false); assert.match(T.state.prChase.error, /scan failed/)
  T.set({ prChase: { ...T.state.prChase, rows: [row(1, [{ kind: 'merge' }])] } }); T.tickPrChase(1, 'merge', true)
  await T.runPrChase(); assert.equal(T.state.prChase.running, false); assert.match(T.state.prChase.error, /connection dropped; the action may still be running/)
  assert.deepEqual(plain(T.state.prChase.ticks), { '1|merge|': true })
})
test('a second scan while one runs sends nothing', async () => {
  let n = 0; const gate = deferred()
  const { T } = loadClient({ fetchImpl: async () => { n++; await gate.promise; return okJson({ ok: true, scannedAt: 1, rows: [] }) } })
  const a = T.loadPrChase(); const b = T.loadPrChase(); gate.resolve(); await Promise.all([a, b]); assert.equal(n, 1)
})
test('summary words: plural forms and the prompt phrase', async () => {
  const rows = [row(1, [{ kind: 'dm', reviewer: 'a@b.com' }, { kind: 'dm', reviewer: 'c@d.com' }]), row(2, [{ kind: 'merge' }]), row(3, [{ kind: 'merge' }]), row(4, [{ kind: 'address' }])]
  const { T } = loadClient({ fetchImpl: async () => okJson({ ok: true, scannedAt: 1, rows }) })
  await T.loadPrChase(); await tick()
  assert.equal(T.prChaseSummary(T.state), '')
  T.tickPrChase(1, 'dm', true, 'a@b.com'); T.tickPrChase(1, 'dm', true, 'c@d.com'); T.tickPrChase(2, 'merge', true); T.tickPrChase(3, 'merge', true); T.tickPrChase(4, 'address', true)
  assert.equal(T.prChaseSummary(T.state), 'DM 2 reviewers, merge 2 PRs, prompt 1 session')
  T.tickPrChase(2, 'merge', false)
  assert.equal(T.prChaseSummary(T.state), 'DM 2 reviewers, merge 1 PR, prompt 1 session')
})

// ---- render --------------------------------------------------------------------------------------------------------------------

function render(rows, { scannedAt = Date.now() } = {}) {
  const c = loadClient({
    react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] },
    fetchImpl: async (u) => (/pr-chase\/start/.test(u) ? okJson(jobOf([])) : okJson({ ok: true, scannedAt, rows })),
  })
  c.T.set({ todoForm: { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'chase' } })
  return c
}
const buttons = (tree) => findAll(tree, (n) => n.type === 'button')
const button = (tree, label) => buttons(tree).find((b) => textOf(b) === label)

test('render: chase mode has the four tabs in order, no textarea, no Tune prompt, no workspace select, and a Scan my PRs button', () => {
  const { T } = render([])
  const form = T.TodoForm()
  const tabs = findAll(form, (n) => n.props?.role === 'tablist' && n.props['aria-label'] === 'Kind of todo')[0]
  const tabButtons = findAll(tabs, (n) => n.props?.role === 'tab')
  assert.deepEqual(tabButtons.map((b) => textOf(b)), ['New session', 'Follow up', 'PR chase', 'PR Follow'])
  assert.deepEqual(tabButtons.map((b) => b.props['aria-selected']), [false, false, true, false])
  assert.equal(findAll(form, (n) => n.type === 'textarea').length, 0)
  assert.equal(button(form, 'Tune prompt'), undefined)
  assert.equal(findAll(form, (n) => n.type === 'select').length, 0)
  const panel = findAll(form, (n) => n.type === T.PrChasePanel)
  assert.equal(panel.length, 1, 'the panel is part of the form')
  assert.ok(button(T.PrChasePanel(), 'Scan my PRs'))
  tabButtons[2].props.onClick()
  assert.equal(T.state.todoForm.mode, 'chase')
})
test('render: the other tabs are unchanged and the PR chase tab is selectable from New session', () => {
  const { T } = render([])
  T.set({ todoForm: { ...T.state.todoForm, mode: 'new' } })
  const tabs = findAll(T.TodoForm(), (n) => n.props?.role === 'tab')
  assert.deepEqual(tabs.map((b) => b.props['aria-selected']), [true, false, false, false])
  tabs[2].props.onClick()
  assert.equal(T.state.todoForm.mode, 'chase')
})
test('render: after a scan a row shows id, title as text, status, next step, a checkbox per action, and "Nothing to do here" for none', async () => {
  const rows = [
    row(11, [{ kind: 'merge', label: 'Merge it' }, { kind: 'dm', reviewer: 'a@b.com', label: 'DM Ann' }], { title: '<b>x</b>', status: 'Approved', next: 'Merge it' }),
    row(12, [], { title: 'Quiet one' }),
  ]
  const { T } = render(rows)
  await T.loadPrChase(); await tick()
  const tree = T.PrChaseDialog()
  const text = textOf(tree)
  assert.match(text, /11/); assert.match(text, /<b>x<\/b>/); assert.match(text, /Approved/); assert.match(text, /Quiet one/)
  assert.equal(findAll(tree, (n) => n.type === 'b').length, 0, 'a title is never an element')
  const boxes = findAll(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')
  assert.equal(boxes.length, 2)
  assert.match(textOf(tree), /Merge it/); assert.match(textOf(tree), /DM Ann/)
  assert.match(text, /Nothing to do here/)
  assert.equal((text.match(/Nothing to do here/g) || []).length, 1)
  // ticking a box through its handler fills the summary and enables Confirm
  const confirm = () => button(T.PrChaseDialog(), 'Confirm')
  assert.equal(confirm().props.disabled, true)
  boxes[1].props.onChange({ target: { checked: true } })
  assert.equal(confirm().props.disabled, false)
  assert.match(textOf(T.PrChaseDialog()), /DM 1 reviewer/)
  assert.equal(findAll(T.PrChaseDialog(), (n) => n.type === 'input' && n.props.type === 'checkbox')[1].props.checked, true)
})
test('render: the PR link is built from the integer id and a valid repo name; a hostile title or repo adds none', async () => {
  const rows = [
    row(21, [], { repo: 'CTnP-QA', title: '<a href="https://evil.example">x</a>' }),
    row(22, [], { repo: 'x"><script>', title: 'Bad repo' }),
    row('23', [], { repo: 'CTnP-QA', title: 'String id' }),
  ]
  const { T } = render(rows)
  await T.loadPrChase(); await tick()
  const tree = T.PrChaseDialog()
  const links = findAll(tree, (n) => n.type === 'a')
  assert.equal(links.length, 1)
  assert.equal(links[0].props.href, 'https://ingeniuxdev.visualstudio.com/DefaultCollection/Ingeniux/_git/CTnP-QA/pullrequest/21')
  assert.equal(links[0].props.target, '_blank'); assert.equal(links[0].props.rel, 'noopener noreferrer')
  assert.match(textOf(tree), /evil\.example/, 'the hostile title is shown as text')
  assert.equal(findAll(tree, (n) => n.props && 'dangerouslySetInnerHTML' in n.props).length, 0)
  assert.equal(findAll(tree, (n) => n.type === 'script').length, 0)
})
test('render: Scan is disabled while scanning or running; Confirm is disabled while running', async () => {
  const { T } = render([row(1, [{ kind: 'merge', label: 'Merge' }])])
  await T.loadPrChase(); await tick()
  assert.equal(button(T.PrChasePanel(), 'Scan again').props.disabled, false)
  T.set({ prChase: { ...T.state.prChase, scanning: true } })
  assert.equal(buttons(T.PrChasePanel()).find((b) => /Scanning/.test(textOf(b))).props.disabled, true)
  T.set({ prChase: { ...T.state.prChase, scanning: false, running: true } })
  assert.equal(button(T.PrChasePanel(), 'Scan again').props.disabled, true)
  T.set({ prChase: { ...T.state.prChase, ticks: { '1|merge|': true } } })
  assert.equal(buttons(T.PrChaseDialog()).find((b) => /^(Confirm|Working)/.test(textOf(b))).props.disabled, true)
})
test('render: Cancel closes the form', () => {
  const { T } = render([])
  button(T.PrChasePanel(), 'Cancel').props.onClick()
  assert.equal(T.state.todoForm.open, false)
})
test('render: the scan stamp and the error line show', async () => {
  const { T } = render([row(1)], { scannedAt: Date.now() - 3 * 60000 })
  await T.loadPrChase(); await tick()
  assert.match(textOf(T.PrChasePanel()), /Scanned 3 min ago/)
  T.set({ prChase: { ...T.state.prChase, error: 'Boom text' } })
  assert.equal(findAll(T.PrChaseDialog(), (n) => n.props?.className === 'rq-err').map(textOf)[0], 'Boom text', 'in the dialog while it is open')
  T.closePrChaseDialog()
  assert.equal(findAll(T.PrChasePanel(), (n) => n.props?.className === 'rq-err').map(textOf)[0], 'Boom text', 'in the form panel once it is closed')
})

// ---- review fixes: results outlive their row, scan/confirm races, the chase form loads no dropdown data ------------------------------

test('render: a merged PR whose row is gone after the re-scan stays visible in a Results list with its result and detail', async () => {
  let scans = 0
  const c = loadClient({ react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] }, fetchImpl: async (u) => {
    if (/pr-chase\/start/.test(u)) return okJson(jobOf([{ prId: 41, kind: 'merge', result: 'merged', detail: 'abc1234def56' }]))
    scans++
    return okJson({ ok: true, scannedAt: 1, rows: scans === 1 ? [row(41, [{ kind: 'merge', label: 'Merge now' }])] : [] })
  } })
  const { T } = c
  T.set({ todoForm: { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'chase' } })
  await T.loadPrChase(); await tick(); T.tickPrChase(41, 'merge', true)
  await T.runPrChase(); await tick()
  assert.equal(T.state.prChase.rows.length, 0)
  const tree = T.PrChaseDialog()
  const list = findAll(tree, (n) => n.props?.className === 'rq-chase-results')
  assert.equal(list.length, 1)
  const text = textOf(list[0])
  assert.match(text, /Results/); assert.match(text, /#41/); assert.match(text, /Merge/); assert.match(text, /Merged/); assert.match(text, /abc1234def56/)
  assert.equal(findAll(tree, (n) => n.type === 'a').length, 0, 'no link without a repo')
})
test('render: a merged result says how the hand-over went (session archived and follow-up started, or not done)', async () => {
  for (const [handover, want] of [['done', /PR session archived/], ['offered', /Archive card/], ['retrying', /retried automatically/], ['failed', /archive the PR session and start the follow-up yourself/]]) {
    let scans = 0
    const c = loadClient({ react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] }, fetchImpl: async (u) => {
      if (/pr-chase\/start/.test(u)) return okJson(jobOf([{ prId: 41, kind: 'merge', result: 'merged', detail: 'abc1234def56', handover }]))
      scans++
      return okJson({ ok: true, scannedAt: 1, rows: scans === 1 ? [row(41, [{ kind: 'merge', label: 'Merge now' }])] : [] })
    } })
    const { T } = c
    T.set({ todoForm: { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'chase' } })
    await T.loadPrChase(); await tick(); T.tickPrChase(41, 'merge', true)
    await T.runPrChase(); await tick()
    const text = textOf(findAll(T.PrChaseDialog(), (n) => n.props?.className === 'rq-chase-results')[0])
    assert.match(text, /Merged/); assert.match(text, /abc1234def56/); assert.match(text, want, handover)
  }
})
test('render: a merged result without a hand-over field shows no hand-over text', async () => {
  const { T } = render([])
  T.set({ prChase: { ...T.state.prChase, rows: [], dialog: true, results: { '5|merge|': { result: 'merged', detail: 'abc' } } } })
  assert.ok(!/PR session|follow-up/.test(textOf(T.PrChaseDialog())))
})
test('render: a result whose row is still listed is shown on the row, not twice in the Results list', async () => {
  const { T } = render([row(1, [{ kind: 'merge' }])])
  await T.loadPrChase(); await tick()
  T.set({ prChase: { ...T.state.prChase, results: { '1|merge|': { result: 'changed' }, '2|dm|a@b.com': { result: 'done' } } } })
  const tree = T.PrChaseDialog()
  assert.equal(findAll(tree, (n) => n.props?.className === 'rq-chase-result').length, 1)
  const orphans = findAll(tree, (n) => n.props?.className === 'rq-chase-orphan').map(textOf)
  assert.equal(orphans.length, 1); assert.match(orphans[0], /#2/); assert.match(orphans[0], /DM sent/)
  assert.ok(!/Changed since the scan/.test(orphans.join(' ')))
})
test('render: hostile detail text in the Results list is a text child, not markup', async () => {
  const { T } = render([])
  T.set({ prChase: { ...T.state.prChase, rows: [], dialog: true, results: { '5|merge|': { result: 'merge-rejected', detail: '<img src=x onerror=1>' } } } })
  const tree = T.PrChaseDialog()
  assert.match(textOf(tree), /<img src=x onerror=1>/); assert.equal(findAll(tree, (n) => n.type === 'img').length, 0)
})

test('render: Confirm and every action checkbox are disabled while a scan or an action runs', async () => {
  const { T } = render([row(1, [{ kind: 'merge', label: 'Merge' }])])
  await T.loadPrChase(); await tick(); T.tickPrChase(1, 'merge', true)
  const state = () => ({ confirm: buttons(T.PrChaseDialog()).find((b) => /^(Confirm|Working)/.test(textOf(b))).props.disabled, boxes: findAll(T.PrChaseDialog(), (n) => n.type === 'input' && n.props.type === 'checkbox').map((b) => b.props.disabled) })
  assert.deepEqual(state(), { confirm: false, boxes: [false] })
  T.set({ prChase: { ...T.state.prChase, scanning: true } })
  assert.deepEqual(state(), { confirm: true, boxes: [true] })
  T.set({ prChase: { ...T.state.prChase, scanning: false, running: true } })
  assert.deepEqual(state(), { confirm: true, boxes: [true] })
})
test('a manual scan clears the old results and ticks; the re-scan after an action keeps the results', async () => {
  const { T } = loadClient({ react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] }, fetchImpl: async (u) => (/pr-chase\/start/.test(u)
    ? okJson(jobOf([{ prId: 1, kind: 'merge', result: 'merged', detail: 'abc' }]))
    : okJson({ ok: true, scannedAt: 1, rows: [row(1, [{ kind: 'merge' }])] })) })
  T.set({ todoForm: { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'chase' } })
  await T.loadPrChase(); await tick(); T.tickPrChase(1, 'merge', true)
  await T.runPrChase(); await tick()
  assert.equal(T.state.prChase.results['1|merge|'].result, 'merged', 'kept by the post-action re-scan')
  assert.equal(T.state.prChase.rows.length, 1)
  T.set({ prChase: { ...T.state.prChase, ticks: { '1|merge|': true } } })
  button(T.PrChasePanel(), 'Scan again').props.onClick({ type: 'click' }) // the button passes its event, which must not count as an option
  await tick()
  assert.deepEqual(plain(T.state.prChase.results), {}); assert.deepEqual(plain(T.state.prChase.ticks), {})
})
test('a failed manual scan keeps the old results', async () => {
  const { T } = loadClient({ fetchImpl: async () => okJson({ ok: false, error: 'scan-failed' }, 409) })
  T.set({ prChase: { ...T.state.prChase, results: { '1|merge|': { result: 'merged' } } } })
  await T.loadPrChase(); await tick()
  assert.equal(T.state.prChase.results['1|merge|'].result, 'merged')
})
test('runPrChase does nothing while a scan is in flight, so the post-action re-scan can never be skipped', async () => {
  let posts = 0
  const { T } = loadClient({ fetchImpl: async (u) => { if (/pr-chase\/start/.test(u)) posts++; return okJson({ ok: true, scannedAt: 1, rows: [row(1, [{ kind: 'merge' }])] }) } })
  await T.loadPrChase(); await tick(); T.tickPrChase(1, 'merge', true)
  T.set({ prChase: { ...T.state.prChase, scanning: true } })
  await T.runPrChase(); assert.equal(posts, 0)
})
test('a dropped connection on the action says it may still be running; a non-ok answer keeps "The action failed."', async () => {
  const rows = [row(1, [{ kind: 'merge' }])]
  const down = loadClient({ fetchImpl: async (u) => { if (/pr-chase\/start/.test(u)) throw new Error('down'); return okJson({ ok: true, scannedAt: 1, rows }) } })
  await down.T.loadPrChase(); await tick(); down.T.tickPrChase(1, 'merge', true); await down.T.runPrChase()
  assert.equal(down.T.state.prChase.error, 'The connection dropped; the action may still be running. Scan again.')
  assert.equal(down.T.state.prChase.running, false); assert.deepEqual(plain(down.T.state.prChase.ticks), { '1|merge|': true })
  const bad = loadClient({ fetchImpl: async (u) => { if (/pr-chase\/start/.test(u)) return okJson({ ok: false, error: 'weird' }, 500); return okJson({ ok: true, scannedAt: 1, rows }) } })
  await bad.T.loadPrChase(); await tick(); bad.T.tickPrChase(1, 'merge', true); await bad.T.runPrChase()
  assert.equal(bad.T.state.prChase.error, 'The action failed.')
})

test('a draft restored open in chase mode fetches no workspaces or efforts; opening the form in chase mode does not either', async () => {
  const KEY = 'dsh-review-queue.todoDraft'
  const urls = []
  const { mod, T } = loadClient({ stored: { [KEY]: JSON.stringify({ text: '', open: true, mode: 'chase' }) }, fetchImpl: async (u) => { urls.push(u); return okJson({ workspaces: [], efforts: [] }) } })
  mod.apply({ effect() {}, slots: {}, uiWorkspace: undefined })
  await tick()
  assert.equal(formOf(T).mode, 'chase'); assert.deepEqual(urls, [], 'restore')
  T.set({ todoForm: { ...T.state.todoForm, open: false, mode: 'chase' } })
  T.openTodoForm(); await tick()
  assert.equal(T.state.todoForm.open, true); assert.deepEqual(urls, [], 'open')
  // control: a New session form still loads them
  T.set({ todoForm: { ...T.state.todoForm, open: false, mode: 'new' } })
  T.openTodoForm(); await tick()
  assert.ok(urls.some((u) => /workspaces/.test(u)), 'New session still loads the workspaces')
})
test('the result words have no unreachable no-email entry', () => {
  assert.ok(!/no-email/.test(source))
})
