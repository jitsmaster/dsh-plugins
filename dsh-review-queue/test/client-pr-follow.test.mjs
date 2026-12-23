import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClient, okJson, formOf, savedDraft, need, tick, el, findAll, textOf, deferred, KEY } from './client-todo-helpers.mjs'

// The PR Follow tab of the "+ New todo" form: the fourth tab (after "PR chase"), a read-only list of the PRs the user is asked to review.
// The server (pr-follow.js and pr-follow-run.js at the plugin root) decides the rows and their status words; the client only shows them.
const row = (id, over = {}) => ({
  id, repo: 'CTnP-QA', title: 'T' + id, author: { name: 'Bo Li' }, created: new Date(Date.now() - 3 * 86400_000).toISOString(),
  required: true, myVote: 0, status: 'Required, not voted', ...over,
})
const plain = (v) => JSON.parse(JSON.stringify(v))
const HREF = (repo, id) => 'https://ingeniuxdev.visualstudio.com/DefaultCollection/Ingeniux/_git/' + repo + '/pullrequest/' + id
const FOLLOW_FORM = { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'prfollow' }
const buttons = (tree) => findAll(tree, (n) => n.type === 'button')
const button = (tree, label) => buttons(tree).find((b) => textOf(b) === label)
const scanButton = (tree) => buttons(tree).find((b) => /^(Refresh|Scan(?!ning))/.test(textOf(b)))

/** A client whose scan answers `body` (default: ok with `rows`); every request is recorded in `reqs`. */
function render(rows = [], { body, status = 200, form = FOLLOW_FORM, stored, fetchImpl } = {}) {
  const reqs = []
  const c = loadClient({
    stored,
    react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] },
    fetchImpl: fetchImpl ?? (async (u, o) => { reqs.push({ url: String(u), opts: o }); return okJson(body ?? { ok: true, scannedAt: Date.now(), rows }, status) }),
  })
  if (form) c.T.set({ todoForm: { ...form } })
  return { ...c, reqs }
}
const scansOf = (reqs) => reqs.filter((r) => /pr-follow\/scan/.test(r.url))
const dropdownFetches = (reqs) => reqs.filter((r) => /follow-up-sessions|workspaces|model-efforts/.test(r.url))

// ---- mode, state, helper -------------------------------------------------------------------------------------------------------

test('isPrFollowForm is true only for the "prfollow" mode, and isChaseForm stays false for it', () => {
  const { T } = loadClient()
  need(T, 'isPrFollowForm'); need(T, 'isChaseForm')
  assert.equal(T.isPrFollowForm({ mode: 'prfollow' }), true)
  for (const f of [{ mode: 'chase' }, { mode: 'new' }, { mode: 'followup' }, { mode: 'PRFOLLOW' }, {}, null, undefined]) assert.equal(T.isPrFollowForm(f), false, JSON.stringify(f))
  assert.equal(T.isChaseForm({ mode: 'prfollow' }), false)
  assert.equal(T.isChaseForm({ mode: 'chase' }), true)
})

test('the initial state has an idle prFollow: not scanning, no rows, no stamp, no error', () => {
  const { T } = loadClient()
  assert.ok(T.state.prFollow, 'state.prFollow exists')
  assert.equal(T.state.prFollow.scanning, false)
  assert.equal(T.state.prFollow.rows, undefined); assert.equal(T.state.prFollow.scannedAt, undefined); assert.equal(T.state.prFollow.error, undefined)
})

test('setTodoMode("prfollow") makes it the form mode, keeps it in the draft, and loads no dropdown data', async () => {
  const { T, store, reqs } = render([row(1)], { form: { ...FOLLOW_FORM, mode: 'new', open: false } })
  need(T, 'setTodoMode')
  T.setTodoMode('prfollow'); await tick()
  assert.equal(formOf(T).mode, 'prfollow'); assert.equal(T.isPrFollowForm(T.state.todoForm), true)
  assert.equal(savedDraft(store)?.mode, 'prfollow')
  assert.deepEqual(dropdownFetches(reqs), [], 'no workspaces, efforts or follow-up sessions are fetched')
})

test('setTodoMode("prfollow") starts one scan when there are no rows yet', async () => {
  const { T, reqs } = render([row(1), row(2)])
  T.setTodoMode('prfollow'); await tick()
  assert.equal(scansOf(reqs).length, 1)
  assert.equal(T.state.prFollow.rows.length, 2)
})

test('setTodoMode("prfollow") does not scan again when there are rows already, or while a scan runs', async () => {
  const have = render([row(1)])
  have.T.set({ prFollow: { ...have.T.state.prFollow, rows: [row(1)], scannedAt: 1 } })
  have.T.setTodoMode('prfollow'); await tick()
  assert.equal(formOf(have.T).mode, 'prfollow')
  assert.equal(scansOf(have.reqs).length, 0)
  const busy = render([row(1)])
  busy.T.set({ prFollow: { ...busy.T.state.prFollow, scanning: true } })
  busy.T.setTodoMode('prfollow'); await tick()
  assert.equal(formOf(busy.T).mode, 'prfollow')
  assert.equal(scansOf(busy.reqs).length, 0)
})

test('the other modes do not scan PR Follow, and New session still loads its workspaces', async () => {
  const chase = render([], { form: { ...FOLLOW_FORM, mode: 'new' } })
  assert.equal(typeof chase.T.loadPrFollow, 'function')
  chase.T.setTodoMode('chase'); await tick()
  assert.equal(scansOf(chase.reqs).length, 0)
  const fresh = render([], { form: { ...FOLLOW_FORM, mode: 'prfollow' } })
  fresh.T.setTodoMode('new'); await tick()
  assert.equal(scansOf(fresh.reqs).length, 0)
  assert.equal(formOf(fresh.T).mode, 'new')
  assert.ok(fresh.reqs.some((r) => /workspaces/.test(r.url)), 'New session loads the workspaces')
  const followup = render([], { form: { ...FOLLOW_FORM, mode: 'new' } })
  followup.T.setTodoMode('followup'); await tick()
  assert.equal(scansOf(followup.reqs).length, 0)
})

// ---- draft ------------------------------------------------------------------------------------------------------------------------

test('a saved draft with mode "prfollow" is restored as that mode; an unknown mode is still New session', () => {
  const draft = (mode) => ({ 'dsh-review-queue.todoDraft': JSON.stringify({ text: '', open: false, mode }) })
  assert.equal(formOf(loadClient({ stored: draft('prfollow') }).T).mode, 'prfollow')
  assert.equal(formOf(loadClient({ stored: draft('weird') }).T).mode, 'new')
  assert.equal(formOf(loadClient({ stored: draft('chase') }).T).mode, 'chase')
  assert.equal(formOf(loadClient({ stored: draft('followup') }).T).mode, 'followup')
})

test('leaving the tab takes "prfollow" out of the saved draft again', async () => {
  const { T, store } = render([row(1)], { form: { ...FOLLOW_FORM, mode: 'new' } })
  T.setTodoMode('prfollow'); await tick()
  assert.equal(savedDraft(store).mode, 'prfollow')
  T.setTodoMode('new'); await tick()
  assert.notEqual(savedDraft(store)?.mode, 'prfollow')
})

test('restoring a draft that is open on the PR Follow tab does not scan (the scan also archives) and loads no workspaces or efforts', async () => {
  const urls = []
  const stored = { [KEY]: JSON.stringify({ text: '', open: true, mode: 'prfollow' }) }
  const { mod, T } = loadClient({ stored, fetchImpl: async (u) => { urls.push(String(u)); return okJson({ ok: true, scannedAt: 1, rows: [row(1)] }) } })
  mod.apply({ effect() {}, slots: {}, uiWorkspace: undefined }) // the plugin starting: a draft restored open fetches what its tab needs
  await tick()
  assert.equal(formOf(T).mode, 'prfollow')
  assert.deepEqual(urls, [], 'nothing is fetched: the scan runs only from the Scan button or a click on the tab')
  assert.equal(T.state.prFollow.rows, undefined)
})

test('restoring a draft on the PR Follow tab that is closed fetches nothing', async () => {
  const urls = []
  const stored = { [KEY]: JSON.stringify({ text: '', open: false, mode: 'prfollow' }) }
  const { mod, T } = loadClient({ stored, fetchImpl: async (u) => { urls.push(String(u)); return okJson({}) } })
  mod.apply({ effect() {}, slots: {}, uiWorkspace: undefined })
  await tick()
  assert.equal(formOf(T).mode, 'prfollow')
  assert.deepEqual(urls, [])
})

test('opening the form while it is on the PR Follow tab does not scan and loads no dropdown data', async () => {
  const { T, reqs } = render([row(1)], { form: { ...FOLLOW_FORM, open: false } })
  T.openTodoForm(); await tick()
  assert.equal(scansOf(reqs).length, 0)
  assert.deepEqual(dropdownFetches(reqs), [])
})

// ---- loadPrFollow ------------------------------------------------------------------------------------------------------------------

test('loadPrFollow posts to /v1/pr-follow/scan like the PR chase scan: POST, same-origin, JSON, body "{}"', async () => {
  const { T, reqs } = render([row(1)])
  need(T, 'loadPrFollow')
  await T.loadPrFollow(); await tick()
  assert.equal(reqs.length, 1)
  assert.match(reqs[0].url, /\/v1\/pr-follow\/scan$/)
  assert.equal(reqs[0].opts.method, 'POST'); assert.equal(reqs[0].opts.credentials, 'same-origin')
  assert.deepEqual(plain(reqs[0].opts.headers), { 'content-type': 'application/json' })
  assert.equal(reqs[0].opts.body, '{}')
})

test('loadPrFollow stores the rows and the stamp and is not scanning afterwards', async () => {
  const { T } = render([], { body: { ok: true, scannedAt: 5, rows: [row(1), row(2)] } })
  await T.loadPrFollow(); await tick()
  assert.deepEqual(T.state.prFollow.rows.map((r) => r.id), [1, 2])
  assert.equal(T.state.prFollow.scannedAt, 5); assert.equal(T.state.prFollow.scanning, false); assert.equal(T.state.prFollow.error, undefined)
})

test('loadPrFollow does not touch the PR chase state', async () => {
  const { T } = render([row(1)])
  const before = JSON.stringify(T.state.prChase)
  await T.loadPrFollow(); await tick()
  assert.equal(JSON.stringify(T.state.prChase), before)
})

test('loadPrFollow is single flight: it is scanning meanwhile, and a second call does nothing', async () => {
  const gate = deferred(); let n = 0
  const { T } = render([], { fetchImpl: async () => { n++; await gate.promise; return okJson({ ok: true, scannedAt: 1, rows: [row(1)] }) } })
  const first = T.loadPrFollow()
  assert.equal(T.state.prFollow.scanning, true)
  const second = T.loadPrFollow()
  gate.resolve()
  await Promise.all([first, second]); await tick()
  assert.equal(n, 1)
  assert.equal(T.state.prFollow.scanning, false)
})

test('loadPrFollow can run again after a scan ended (Refresh)', async () => {
  let n = 0
  const { T } = render([], { fetchImpl: async () => { n++; return okJson({ ok: true, scannedAt: n, rows: [row(n)] }) } })
  await T.loadPrFollow(); await T.loadPrFollow(); await tick()
  assert.equal(n, 2)
  assert.equal(T.state.prFollow.scannedAt, 2); assert.deepEqual(T.state.prFollow.rows.map((r) => r.id), [2])
})

test('an error code becomes plain words: no-pat names AZURE_DEVOPS_EXT_PAT, scan-failed says it failed, unavailable says not available', async () => {
  for (const [error, status, re] of [['no-pat', 409, /AZURE_DEVOPS_EXT_PAT/], ['scan-failed', 409, /fail/i], ['unavailable', 409, /not available/]]) {
    const { T } = render([], { body: { ok: false, error }, status })
    await T.loadPrFollow(); await tick()
    assert.match(T.state.prFollow.error, re, error)
    assert.equal(T.state.prFollow.scanning, false, error)
    assert.notEqual(T.state.prFollow.error, error, 'words, not the code')
  }
})

test('a scan on an old server (404) says to restart DSH', async () => {
  const { T } = render([], { body: { error: 'not-found' }, status: 404 })
  await T.loadPrFollow(); await tick()
  assert.match(T.state.prFollow.error, /Restart DSH/)
})

test('an unknown error code and a dropped connection also end in an error text and an idle scan', async () => {
  const odd = render([], { body: { ok: false, error: 'strange' }, status: 500 })
  await odd.T.loadPrFollow(); await tick()
  assert.equal(typeof odd.T.state.prFollow.error, 'string'); assert.ok(odd.T.state.prFollow.error.length > 0); assert.equal(odd.T.state.prFollow.scanning, false)
  const down = render([], { fetchImpl: async () => { throw new Error('down') } })
  await down.T.loadPrFollow(); await tick()
  assert.equal(typeof down.T.state.prFollow.error, 'string'); assert.ok(down.T.state.prFollow.error.length > 0); assert.equal(down.T.state.prFollow.scanning, false)
})

test('a failed re-scan keeps the rows of the last good one, and the next good scan clears the error', async () => {
  let ok = true
  const { T } = render([], { fetchImpl: async () => (ok ? okJson({ ok: true, scannedAt: 1, rows: [row(1)] }) : okJson({ ok: false, error: 'scan-failed' }, 409)) })
  await T.loadPrFollow(); await tick()
  ok = false
  await T.loadPrFollow(); await tick()
  assert.equal(T.state.prFollow.rows.length, 1); assert.ok(T.state.prFollow.error)
  ok = true
  await T.loadPrFollow(); await tick()
  assert.equal(T.state.prFollow.error, undefined)
})

// ---- PrFollowPanel -------------------------------------------------------------------------------------------------------------------

test('PrFollowPanel has a scan button that scans; while a scan runs it says Scanning…', async () => {
  const gate = deferred(); let n = 0
  const { T } = render([], { fetchImpl: async () => { n++; await gate.promise; return okJson({ ok: true, scannedAt: 1, rows: [] }) } })
  need(T, 'PrFollowPanel')
  const idle = scanButton(T.PrFollowPanel())
  assert.ok(idle, 'a Refresh or Scan button')
  idle.props.onClick()
  assert.equal(n, 1)
  assert.ok(button(T.PrFollowPanel(), 'Scanning…'), 'the button says Scanning…')
  assert.equal(scanButton(T.PrFollowPanel()), undefined)
  gate.resolve(); await tick(); await tick()
  assert.equal(button(T.PrFollowPanel(), 'Scanning…'), undefined)
  assert.ok(scanButton(T.PrFollowPanel()))
})

test('PrFollowPanel shows how old the scan is once there is a stamp, and not before', async () => {
  const { T } = render([row(1)])
  assert.doesNotMatch(textOf(T.PrFollowPanel()), /Scanned/)
  await T.loadPrFollow(); await tick()
  assert.match(textOf(T.PrFollowPanel()), /Scanned/)
})

test('PrFollowPanel counts the PRs from the rows (the client has no server text)', async () => {
  const many = render([row(1), row(2), row(3, { required: false, status: 'Optional, not voted' })])
  await many.T.loadPrFollow(); await tick()
  assert.match(textOf(many.T.PrFollowPanel()), /3 PRs need your review \(2 required\)/)
  const one = render([row(1)])
  await one.T.loadPrFollow(); await tick()
  assert.match(textOf(one.T.PrFollowPanel()), /1 PR needs your review \(1 required\)/)
  assert.doesNotMatch(textOf(one.T.PrFollowPanel()), /No PRs are waiting/)
})

test('PrFollowPanel with no rows says no PR is waiting, and has no table; before the first scan it says neither', async () => {
  const none = render([])
  await none.T.loadPrFollow(); await tick()
  const tree = none.T.PrFollowPanel()
  assert.match(textOf(tree), /No PRs are waiting for your review\./)
  assert.equal(findAll(tree, (n) => n.type === 'table').length, 0)
  const before = render([])
  assert.doesNotMatch(textOf(before.T.PrFollowPanel()), /No PRs are waiting/)
  assert.equal(findAll(before.T.PrFollowPanel(), (n) => n.type === 'table').length, 0)
})

test('PrFollowPanel shows a scan error in a div.rq-err, and none otherwise', async () => {
  const bad = render([], { body: { ok: false, error: 'no-pat' }, status: 409 })
  await bad.T.loadPrFollow(); await tick()
  const errs = findAll(bad.T.PrFollowPanel(), (n) => n.type === 'div' && /\brq-err\b/.test(n.props?.className ?? ''))
  assert.equal(errs.length, 1); assert.match(textOf(errs[0]), /AZURE_DEVOPS_EXT_PAT/)
  const good = render([row(1)])
  await good.T.loadPrFollow(); await tick()
  assert.equal(findAll(good.T.PrFollowPanel(), (n) => /\brq-err\b/.test(n.props?.className ?? '')).length, 0)
})

test('PrFollowPanel table: class rq-chase-table with the columns PR, Author, Role, Status, Age, Review', async () => {
  const { T } = render([row(1)])
  await T.loadPrFollow(); await tick()
  const tables = findAll(T.PrFollowPanel(), (n) => n.type === 'table')
  assert.equal(tables.length, 1)
  assert.match(tables[0].props.className, /\brq-chase-table\b/)
  assert.deepEqual(findAll(tables[0], (n) => n.type === 'th').map(textOf), ['PR', 'Author', 'Role', 'Status', 'Age', 'Review'])
})

const cellsOf = (tree) => findAll(tree, (n) => n.type === 'tbody')[0].children.filter((r) => r.type === 'tr').map((tr) => tr.children.filter((c) => c.type === 'td'))

test('PrFollowPanel rows: PR link and title, author, Required or Optional, the server status as text, an age', async () => {
  const rows = [row(11, { title: 'Add the thing', author: { name: 'Ann Roe' }, required: true, status: 'Required, not voted' }), row(12, { required: false, status: 'Optional, waiting for author' })]
  const { T } = render(rows)
  await T.loadPrFollow(); await tick()
  const body = cellsOf(T.PrFollowPanel())
  assert.equal(body.length, 2)
  assert.ok(body.every((cells) => cells.length === 6), 'six cells per row')
  const [pr, author, role, status, age] = body[0] // the sixth cell is the Review button (client-pr-follow-rereview.test.mjs)
  const link = findAll(pr, (n) => n.type === 'a')
  assert.equal(link.length, 1)
  assert.equal(link[0].props.href, HREF('CTnP-QA', 11)); assert.equal(link[0].props.target, '_blank'); assert.equal(link[0].props.rel, 'noopener noreferrer')
  assert.match(textOf(link[0]), /11/)
  const sub = findAll(pr, (n) => n.type === 'div' && /\brq-sub\b/.test(n.props?.className ?? ''))
  assert.equal(sub.length, 1); assert.equal(textOf(sub[0]), 'Add the thing')
  assert.match(textOf(author), /Ann Roe/)
  assert.equal(textOf(role), 'Required'); assert.equal(textOf(body[1][2]), 'Optional')
  assert.equal(textOf(status), 'Required, not voted'); assert.equal(textOf(body[1][3]), 'Optional, waiting for author')
  assert.ok(textOf(age).length > 0, 'an age is shown')
})

test('PrFollowPanel rows keep the order of the server answer', async () => {
  const { T } = render([row(30), row(10), row(20)])
  await T.loadPrFollow(); await tick()
  assert.deepEqual(cellsOf(T.PrFollowPanel()).map((c) => findAll(c[0], (n) => n.type === 'a')[0].props.href.split('/').pop()), ['30', '10', '20'])
})

test('PrFollowPanel: a hostile title, author or status is plain text, never an element', async () => {
  const title = '<img src=x onerror=alert(1)>'
  const { T } = render([row(1, { title, author: { name: '<b>evil</b>' }, status: '<script>alert(2)</script>' })])
  await T.loadPrFollow(); await tick()
  const tree = T.PrFollowPanel()
  const text = textOf(tree)
  assert.ok(text.includes(title)); assert.ok(text.includes('<b>evil</b>')); assert.ok(text.includes('<script>alert(2)</script>'))
  for (const tag of ['img', 'b', 'script']) assert.equal(findAll(tree, (n) => n.type === tag).length, 0, tag + ' is never an element')
  assert.ok(findAll(tree, (n) => n.props && Object.keys(n.props).some((k) => /^on(error|load)$/i.test(k) || k === 'dangerouslySetInnerHTML')).length === 0)
})

test('PrFollowPanel links only a PR with an integer id and a plain repo name', async () => {
  const rows = [
    row(21, { repo: 'CTnP-QA', title: '<a href="https://evil.example">x</a>' }),
    row(22, { repo: 'x"><script>', title: 'Bad repo' }),
    row('23', { repo: 'CTnP-QA', title: 'String id' }),
    row(24, { repo: '../../evil', title: 'Path repo' }),
    row(25, { repo: undefined, title: 'No repo' }),
    row(26, { repo: '..', title: 'Dot dot repo' }),
    row(27, { repo: '.', title: 'Dot repo' }),
  ]
  const { T } = render(rows)
  await T.loadPrFollow(); await tick()
  const tree = T.PrFollowPanel()
  const links = findAll(tree, (n) => n.type === 'a')
  assert.equal(links.length, 1)
  assert.equal(links[0].props.href, HREF('CTnP-QA', 21))
  assert.match(textOf(tree), /Bad repo/); assert.match(textOf(tree), /String id/); assert.match(textOf(tree), /No repo/); assert.match(textOf(tree), /Dot dot repo/); assert.match(textOf(tree), /Dot repo/)
  assert.equal(findAll(tree, (n) => n.props?.href && !/^https:\/\/ingeniuxdev\.visualstudio\.com\//.test(n.props.href)).length, 0)
})

test('PrFollowPanel still shows a row whose fields are junk', async () => {
  const { T } = render([row(1, { title: undefined, author: undefined, status: undefined, created: 'not a date', required: undefined })])
  await T.loadPrFollow(); await tick()
  assert.equal(cellsOf(T.PrFollowPanel()).length, 1)
})

// ---- Open session ---------------------------------------------------------------------------------------------------------------------

const openLinks = (tree) => findAll(tree, (n) => n.props?.['data-rq'] === 'follow-open-session')

test('a row with a review session shows Open session ↗, a row without one does not, and it needs a host that can open sessions', async () => {
  const { T } = render([row(1, { sessionId: 's-1', sessionRunning: false }), row(2)])
  await T.loadPrFollow(); await tick()
  assert.equal(openLinks(T.PrFollowPanel()).length, 0, 'no host opener, no link')
  const opened = []
  need(T, 'setHostOpen'); T.setHostOpen((id) => { opened.push(id) })
  const found = openLinks(T.PrFollowPanel())
  assert.equal(found.length, 1)
  assert.equal(found[0].type, 'button'); assert.match(textOf(found[0]), /Open session ↗/)
  found[0].props.onClick(); await tick()
  assert.deepEqual(opened, ['s-1'])
  assert.ok(findAll(cellsOf(T.PrFollowPanel())[0][0], (n) => n.props?.['data-rq'] === 'follow-open-session').length === 1, 'the link is in the PR cell of its own row')
  assert.equal(openLinks(cellsOf(T.PrFollowPanel())[1][0]).length, 0)
})

test('Open session ignores a row whose sessionId is missing, empty or not a string', async () => {
  const { T } = render([row(1, { sessionId: '' }), row(2, { sessionId: 5 }), row(3, { sessionId: null }), row(4, { sessionId: ['s'] }), row(5)])
  await T.loadPrFollow(); await tick()
  T.setHostOpen(() => {})
  assert.equal(openLinks(T.PrFollowPanel()).length, 0)
})

test('Open session opens through the shared session path with the id "follow-<pr id>": a host that refuses puts the error on that id', async () => {
  const { T } = render([row(7, { sessionId: 's-7' })])
  await T.loadPrFollow(); await tick()
  T.setHostOpen(() => { throw new Error('gone') })
  openLinks(T.PrFollowPanel())[0].props.onClick(); await tick()
  assert.ok(T.state.errors['follow-7'], 'the failure is keyed by follow-7')
  assert.equal(T.state.errors['chase-7'], undefined)
})

test('Open session closes nothing else: the form stays open on the tab and the rows stay', async () => {
  const { T } = render([row(7, { sessionId: 's-7' })])
  await T.loadPrFollow(); await tick()
  T.set({ prChase: { ...T.state.prChase, dialog: true } })
  T.setHostOpen(() => {})
  openLinks(T.PrFollowPanel())[0].props.onClick(); await tick()
  assert.equal(T.state.todoForm.open, true); assert.equal(T.state.todoForm.mode, 'prfollow')
  assert.equal(T.state.prFollow.rows.length, 1)
  assert.equal(T.state.prChase.dialog, true, 'it does not touch the PR chase dialog')
})

// ---- TodoForm -------------------------------------------------------------------------------------------------------------------------

const tabsOf = (T) => findAll(findAll(T.TodoForm(), (n) => n.props?.role === 'tablist' && n.props['aria-label'] === 'Kind of todo')[0], (n) => n.props?.role === 'tab')

test('TodoForm has four tabs and PR Follow is the fourth, right after PR chase', () => {
  const { T } = render([])
  const tabs = tabsOf(T)
  assert.deepEqual(tabs.map(textOf), ['New session', 'Follow up', 'PR chase', 'PR Follow'])
  assert.deepEqual(tabs.map((b) => b.props['aria-selected']), [false, false, false, true])
})

test('only the selected tab is selected in every mode', () => {
  for (const [mode, at] of [['new', 0], ['followup', 1], ['chase', 2], ['prfollow', 3]]) {
    const { T } = render([], { form: { ...FOLLOW_FORM, mode } })
    assert.deepEqual(tabsOf(T).map((b) => b.props['aria-selected']), [0, 1, 2, 3].map((i) => i === at), mode)
  }
})

test('the PR Follow tab is selectable: clicking it switches the form and scans', async () => {
  const { T, reqs } = render([row(1)], { form: { ...FOLLOW_FORM, mode: 'chase' } })
  tabsOf(T)[3].props.onClick(); await tick()
  assert.equal(T.state.todoForm.mode, 'prfollow')
  assert.equal(scansOf(reqs).length, 1)
})

test('the tabs are disabled while the form is busy or tuning, the PR Follow tab too', () => {
  for (const over of [{ busy: true }, { tuning: true }]) {
    const { T } = render([], { form: { ...FOLLOW_FORM, ...over } })
    assert.deepEqual(tabsOf(T).map((b) => b.props.disabled), [true, true, true, true], JSON.stringify(over))
  }
  const { T } = render([])
  assert.deepEqual(tabsOf(T).map((b) => b.props.disabled), [false, false, false, false])
})

test('in PR Follow mode the form is the tabs and the panel only: no textarea, no workspace select, no Tune prompt, no PR chase panel', () => {
  const { T } = render([])
  const form = T.TodoForm()
  assert.equal(findAll(form, (n) => n.type === T.PrFollowPanel).length, 1, 'the panel is part of the form')
  assert.equal(findAll(form, (n) => n.type === T.PrChasePanel).length, 0)
  assert.equal(findAll(form, (n) => n.type === 'textarea').length, 0)
  assert.equal(findAll(form, (n) => n.type === 'select').length, 0)
  assert.equal(button(form, 'Tune prompt'), undefined)
})

test('the PR chase and New session forms do not show the PR Follow panel', () => {
  assert.equal(typeof render([]).T.PrFollowPanel, 'function', 'the panel exists')
  const chase = render([], { form: { ...FOLLOW_FORM, mode: 'chase' } })
  const form = chase.T.TodoForm()
  assert.equal(findAll(form, (n) => n.type === chase.T.PrFollowPanel).length, 0)
  assert.equal(findAll(form, (n) => n.type === chase.T.PrChasePanel).length, 1)
  const fresh = render([], { form: { ...FOLLOW_FORM, mode: 'new' } })
  assert.equal(findAll(fresh.T.TodoForm(), (n) => n.type === fresh.T.PrFollowPanel).length, 0)
})

test('Cancel-like closing of the form leaves the PR Follow rows in place for the next opening', async () => {
  const { T, reqs } = render([row(1)])
  await T.loadPrFollow(); await tick()
  T.closeTodoForm()
  T.openTodoForm(); await tick()
  assert.equal(T.state.prFollow.rows.length, 1)
  assert.equal(scansOf(reqs).length, 1, 'rows are already there, so no second scan')
})
