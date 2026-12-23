import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClient, okJson, need, tick, el, findAll, textOf, deferred } from './client-todo-helpers.mjs'

// Round 2 of the PR Follow tab: the "Review" column with a one-click Re-review button per row (POST /v1/pr-follow/rereview { prId }),
// a one-line result per row from a FIXED word map (never server text), a re-scan after a result that made a session, and the "Archived ..." lines of a scan.
const row = (id, over = {}) => ({
  id, repo: 'CTnP-QA', title: 'T' + id, author: { name: 'Bo Li' }, created: new Date(Date.now() - 3 * 86400_000).toISOString(),
  required: true, myVote: 0, status: 'Required, not voted', ...over,
})
const FOLLOW_FORM = { open: true, text: '', workspaceId: '', sparc: false, busy: false, error: undefined, mode: 'prfollow' }
const OLD_SERVER = 'The Coding Boss Review Queue server is older than this page and does not know this action. Restart DSH.'
const REREVIEW = /\/v1\/pr-follow\/rereview$/
const plain = (v) => JSON.parse(JSON.stringify(v))

/** A client whose scan answers scanBody(n) (n = 1, 2, ...; default ok with `rows`) and whose re-review answers rereview(body, opts) (default prompted). Every request is recorded. */
function render({ rows = [row(12), row(13)], scanBody, rereview, form = FOLLOW_FORM } = {}) {
  const reqs = []
  let scanN = 0
  const c = loadClient({
    react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] },
    fetchImpl: async (u, o) => {
      reqs.push({ url: String(u), opts: o })
      if (REREVIEW.test(String(u))) return rereview ? rereview(JSON.parse(o.body), o) : okJson({ ok: true, result: 'prompted', detail: 'prompt queued in the session' })
      scanN++
      return okJson(scanBody ? scanBody(scanN) : { ok: true, scannedAt: scanN, rows })
    },
  })
  c.T.set({ todoForm: { ...form } })
  return { ...c, reqs }
}
const rereviewsOf = (reqs) => reqs.filter((r) => REREVIEW.test(r.url))
const scansOf = (reqs) => reqs.filter((r) => /pr-follow\/scan/.test(r.url))
const cellsOf = (tree) => findAll(tree, (n) => n.type === 'tbody')[0].children.filter((r) => r.type === 'tr').map((tr) => tr.children.filter((c) => c.type === 'td'))
const reviewCell = (T, i) => cellsOf(T.PrFollowPanel())[i][5]
const buttonIn = (cell) => findAll(cell, (n) => n.props?.['data-rq'] === 'follow-rereview')
const resultIn = (cell) => findAll(cell, (n) => n.props?.['data-rq'] === 'follow-rereview-result')
const allButtons = (T) => cellsOf(T.PrFollowPanel()).map((cells) => buttonIn(cells[5])[0])
const loaded = async (o) => { const r = render(o); await r.T.loadPrFollow(); await tick(); return r }

// ---- the button -----------------------------------------------------------------------------------------------------------------------------

test('every row has exactly one Re-review button in its Review cell, a real button labelled Re-review', async () => {
  const { T } = await loaded({ rows: [row(12), row(13), row(14)] })
  const cells = cellsOf(T.PrFollowPanel())
  assert.equal(cells.length, 3)
  for (let i = 0; i < 3; i++) {
    const found = buttonIn(cells[i][5])
    assert.equal(found.length, 1, 'row ' + i); assert.equal(found[0].type, 'button'); assert.equal(found[0].props.type, 'button')
    assert.equal(textOf(found[0]), 'Re-review')
    assert.equal(found[0].props.disabled, false, 'idle: enabled')
  }
  assert.equal(findAll(T.PrFollowPanel(), (n) => n.props?.['data-rq'] === 'follow-rereview').length, 3, 'no button outside the Review cells')
})

test('the button title says "Prompt the existing review session" with a session id and "Start a new review session" without one', async () => {
  const { T } = await loaded({ rows: [row(1, { sessionId: 's-1', sessionRunning: false }), row(2), row(3, { sessionId: '' }), row(4, { sessionId: 7 }), row(5, { sessionId: null })] })
  const titles = allButtons(T).map((b) => b.props.title)
  assert.deepEqual(titles, ['Prompt the existing review session', 'Start a new review session', 'Start a new review session', 'Start a new review session', 'Start a new review session'])
})

test('no result line is shown before a click', async () => {
  const { T } = await loaded()
  assert.equal(findAll(T.PrFollowPanel(), (n) => n.props?.['data-rq'] === 'follow-rereview-result').length, 0)
})

// ---- the call -------------------------------------------------------------------------------------------------------------------------------

test('clicking Re-review posts { "prId": <number> } to /v1/pr-follow/rereview with the same fetch options as the scan', async () => {
  const { T, reqs } = await loaded({ rows: [row(12), row(13)] })
  need(T, 'rereviewPrFollow')
  buttonIn(reviewCell(T, 1))[0].props.onClick(); await tick()
  const sent = rereviewsOf(reqs)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].opts.method, 'POST'); assert.equal(sent[0].opts.credentials, 'same-origin')
  assert.deepEqual(plain(sent[0].opts.headers), { 'content-type': 'application/json' })
  assert.equal(sent[0].opts.body, '{"prId":13}', 'only the integer id of the row')
  const scanOpts = scansOf(reqs)[0].opts
  assert.deepEqual(plain(sent[0].opts.headers), plain(scanOpts.headers)); assert.equal(sent[0].opts.credentials, scanOpts.credentials)
})

test('rereviewPrFollow(prId) called directly sends the same body', async () => {
  const { T, reqs } = await loaded()
  await T.rereviewPrFollow(12); await tick()
  assert.equal(rereviewsOf(reqs)[0].opts.body, '{"prId":12}')
})

test('while a re-review runs its button says Working… and is disabled, every other Re-review button is disabled too, and a second call does nothing', async () => {
  const gate = deferred()
  const { T, reqs } = await loaded({ rows: [row(12), row(13)], rereview: async () => { await gate.promise; return okJson({ ok: true, result: 'prompted' }) } })
  const first = T.rereviewPrFollow(12)
  await tick()
  const [a, b] = allButtons(T)
  assert.equal(textOf(a), 'Working…'); assert.equal(a.props.disabled, true)
  assert.equal(textOf(b), 'Re-review'); assert.equal(b.props.disabled, true, 'the server does one at a time')
  const second = T.rereviewPrFollow(13); const third = T.rereviewPrFollow(12)
  await tick()
  assert.equal(rereviewsOf(reqs).length, 1, 'single flight')
  gate.resolve(); await Promise.all([first, second, third]); await tick(); await tick()
  assert.deepEqual(allButtons(T).map((x) => [textOf(x), x.props.disabled]), [['Re-review', false], ['Re-review', false]])
})

test('clicking a disabled-looking second button (onClick of another row while one runs) does nothing', async () => {
  const gate = deferred()
  const { T, reqs } = await loaded({ rows: [row(12), row(13)], rereview: async () => { await gate.promise; return okJson({ ok: true, result: 'changed' }) } })
  buttonIn(reviewCell(T, 0))[0].props.onClick(); await tick()
  buttonIn(reviewCell(T, 1))[0].props.onClick(); await tick()
  assert.equal(rereviewsOf(reqs).length, 1)
  gate.resolve(); await tick(); await tick()
})

// ---- the result words -----------------------------------------------------------------------------------------------------------------------

const WORDS = {
  'prompted': 'Prompt sent to the review session',
  'session-started': 'New review session started',
  'session-queued': 'New session card queued: pick the workspace in the queue',
  'starting-slow': 'The session is still starting; it will show in the sidebar',
  'changed': 'This PR changed since the scan; nothing done',
  'already-requested': 'Already requested a moment ago',
  'failed': 'Failed',
}

test('each result word of the server is shown as its fixed sentence in the result element of that row only', async () => {
  for (const [result, text] of Object.entries(WORDS)) {
    const { T } = await loaded({ rows: [row(12), row(13)], rereview: async () => okJson({ ok: true, result }) })
    await T.rereviewPrFollow(13); await tick(); await tick()
    assert.equal(resultIn(reviewCell(T, 0)).length, 0, 'row 12 has none after ' + result)
    const found = resultIn(reviewCell(T, 1))
    assert.equal(found.length, 1, result); assert.equal(textOf(found[0]), text, result)
  }
})

test('a result word the client does not know is shown as "Done", and no server text (result, detail) ever reaches the page', async () => {
  const hostile = '<img src=x onerror=alert(1)>'
  const { T } = await loaded({ rows: [row(12)], rereview: async () => okJson({ ok: true, result: hostile, detail: 'secret detail text' }) })
  await T.rereviewPrFollow(12); await tick(); await tick()
  assert.equal(textOf(resultIn(reviewCell(T, 0))[0]), 'Done')
  const tree = T.PrFollowPanel()
  assert.ok(!textOf(tree).includes('onerror') && !textOf(tree).includes('secret detail'))
  assert.equal(findAll(tree, (n) => n.type === 'img').length, 0)
})

test('result words and error codes named like object members ("constructor", "toString", "__proto__", "hasOwnProperty") are unknown words, not lookups', async () => {
  for (const word of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
    const ok = await loaded({ rows: [row(12)], rereview: async () => okJson({ ok: true, result: word }) })
    await ok.T.rereviewPrFollow(12); await tick(); await tick()
    assert.equal(textOf(resultIn(reviewCell(ok.T, 0))[0]), 'Done', 'result ' + word)
    const bad = await loaded({ rows: [row(12)], rereview: async () => okJson({ ok: false, error: word }, 409) })
    await bad.T.rereviewPrFollow(12); await tick(); await tick()
    const text = textOf(resultIn(reviewCell(bad.T, 0))[0])
    assert.ok(text.length > 0 && !text.includes('function') && !text.includes('[object'), 'error ' + word + ': ' + text)
  }
})
test('a known result with a server detail still shows only the fixed sentence', async () => {
  const { T } = await loaded({ rows: [row(12)], rereview: async () => okJson({ ok: true, result: 'prompted', detail: 'IGNORE ME <b>x</b>' }) })
  await T.rereviewPrFollow(12); await tick(); await tick()
  assert.equal(textOf(resultIn(reviewCell(T, 0))[0]), WORDS.prompted)
  assert.ok(!textOf(T.PrFollowPanel()).includes('IGNORE ME'))
})

test('results are kept per row: two rows can show their own result at the same time, and a new click on a row replaces its text', async () => {
  const answers = ['failed', 'changed', 'already-requested']
  const { T } = await loaded({ rows: [row(12), row(13)], rereview: async () => okJson({ ok: true, result: answers.shift() }) })
  await T.rereviewPrFollow(12); await tick(); await tick()
  await T.rereviewPrFollow(13); await tick(); await tick()
  assert.equal(textOf(resultIn(reviewCell(T, 0))[0]), WORDS.failed); assert.equal(textOf(resultIn(reviewCell(T, 1))[0]), WORDS.changed)
  await T.rereviewPrFollow(12); await tick(); await tick()
  assert.equal(resultIn(reviewCell(T, 0)).length, 1); assert.equal(textOf(resultIn(reviewCell(T, 0))[0]), WORDS['already-requested'])
  assert.equal(textOf(resultIn(reviewCell(T, 1))[0]), WORDS.changed, 'the other row is untouched')
})

// ---- errors ---------------------------------------------------------------------------------------------------------------------------------

test('an error code of the route becomes plain words in the result element of that row, not in the panel-wide error', async () => {
  const cases = [['no-pat', 409, /AZURE_DEVOPS_EXT_PAT/], ['busy', 409, /^Another re-review is still running\.$/], ['scan-failed', 409, /^The scan failed\. Try again\.$/], ['unavailable', 409, /not available/], ['bad-input', 400, /^That request was not valid\.$/]]
  for (const [error, status, re] of cases) {
    const { T } = await loaded({ rows: [row(12), row(13)], rereview: async () => okJson({ ok: false, error }, status) })
    await T.rereviewPrFollow(13); await tick(); await tick()
    const found = resultIn(reviewCell(T, 1))
    assert.equal(found.length, 1, error); assert.match(textOf(found[0]), re, error); assert.notEqual(textOf(found[0]), error, 'words, not the code')
    assert.equal(resultIn(reviewCell(T, 0)).length, 0, 'the other row shows nothing')
    assert.equal(T.state.prFollow.error, undefined, 'the scan error slot is not used: ' + error)
    assert.equal(findAll(T.PrFollowPanel(), (n) => /\brq-err\b/.test(n.props?.className ?? '')).length, 0, error)
  }
})

test('an old server (404) says the existing "restart DSH" text', async () => {
  const { T } = await loaded({ rows: [row(12)], rereview: async () => okJson({ error: 'not-found' }, 404) })
  await T.rereviewPrFollow(12); await tick(); await tick()
  assert.equal(textOf(resultIn(reviewCell(T, 0))[0]), OLD_SERVER)
})

test('an unknown error code, a hostile error text and a dropped connection end in a plain fixed sentence and a usable button again', async () => {
  const cases = [
    { rereview: async () => okJson({ ok: false, error: 'strange' }, 500), leak: 'strange' },
    { rereview: async () => okJson({ ok: false, error: '<script>alert(1)</script>' }, 409), leak: 'script' },
    { rereview: async () => { throw new Error('down-secret') }, leak: 'down-secret' },
  ]
  for (const c of cases) {
    const { T } = await loaded({ rows: [row(12)], rereview: c.rereview })
    await T.rereviewPrFollow(12); await tick(); await tick()
    const found = resultIn(reviewCell(T, 0))
    assert.equal(found.length, 1); assert.ok(textOf(found[0]).length > 0)
    assert.ok(!textOf(T.PrFollowPanel()).includes(c.leak), c.leak + ' never reaches the page')
    assert.equal(findAll(T.PrFollowPanel(), (n) => n.type === 'script').length, 0)
    const b = allButtons(T)[0]
    assert.equal(textOf(b), 'Re-review'); assert.equal(b.props.disabled, false)
  }
})

test('an error does not start a new scan', async () => {
  const { T, reqs } = await loaded({ rows: [row(12)], rereview: async () => okJson({ ok: false, error: 'busy' }, 409) })
  await T.rereviewPrFollow(12); await tick(); await tick()
  assert.equal(scansOf(reqs).length, 1)
})

// ---- the scan after a result ----------------------------------------------------------------------------------------------------------------

test('after prompted, session-started, session-queued and starting-slow the client scans again; after the other results it does not', async () => {
  for (const result of Object.keys(WORDS)) {
    const again = ['prompted', 'session-started', 'session-queued', 'starting-slow'].includes(result)
    const { T, reqs } = await loaded({ rows: [row(12)], rereview: async () => okJson({ ok: true, result }) })
    assert.equal(scansOf(reqs).length, 1)
    await T.rereviewPrFollow(12); await tick(); await tick(); await tick()
    assert.equal(scansOf(reqs).length, again ? 2 : 1, result)
  }
})

test('the new scan keeps the result text of the row and brings the session link that did not exist before', async () => {
  const { T, reqs } = await loaded({
    rows: [],
    scanBody: (n) => ({ ok: true, scannedAt: n, rows: [n === 1 ? row(12) : row(12, { sessionId: 's-12', sessionRunning: false })] }),
    rereview: async () => okJson({ ok: true, result: 'session-started' }),
  })
  const opened = []
  T.setHostOpen((id) => { opened.push(id) })
  assert.equal(findAll(T.PrFollowPanel(), (n) => n.props?.['data-rq'] === 'follow-open-session').length, 0)
  assert.equal(buttonIn(reviewCell(T, 0))[0].props.title, 'Start a new review session')
  await T.rereviewPrFollow(12); await tick(); await tick(); await tick()
  assert.equal(scansOf(reqs).length, 2)
  assert.equal(textOf(resultIn(reviewCell(T, 0))[0]), WORDS['session-started'], 'the text survives the scan')
  const links = findAll(T.PrFollowPanel(), (n) => n.props?.['data-rq'] === 'follow-open-session')
  assert.equal(links.length, 1); links[0].props.onClick(); await tick()
  assert.deepEqual(opened, ['s-12'])
  assert.equal(buttonIn(reviewCell(T, 0))[0].props.title, 'Prompt the existing review session')
})

test('the Re-review buttons are enabled again once the re-review and its scan are over', async () => {
  const { T } = await loaded({ rows: [row(12), row(13)] })
  await T.rereviewPrFollow(12); await tick(); await tick(); await tick()
  assert.deepEqual(allButtons(T).map((b) => [textOf(b), b.props.disabled]), [['Re-review', false], ['Re-review', false]])
})

// ---- archived lines --------------------------------------------------------------------------------------------------------------------------

const archivedLines = (T) => findAll(T.PrFollowPanel(), (n) => n.props?.['data-rq'] === 'follow-archived').flatMap((n) => { const kids = n.children.filter((c) => c && typeof c === 'object'); return kids.length ? kids.map(textOf) : [textOf(n)] })

test('a scan with archived: [ids] shows one "Archived the review session of PR <id> (approved)" line per id', async () => {
  const { T } = await loaded({ rows: [row(12)], scanBody: (n) => ({ ok: true, scannedAt: n, rows: [row(12)], archived: [500, 7] }) })
  assert.deepEqual(archivedLines(T), ['Archived the review session of PR 500 (approved)', 'Archived the review session of PR 7 (approved)'])
})

test('ids that are not integers are filtered out and never reach the page; archived that is not a list shows nothing', async () => {
  const { T } = await loaded({ scanBody: (n) => ({ ok: true, scannedAt: n, rows: [row(12)], archived: [500, '8', 1.5, null, {}, [9], '<img src=x onerror=alert(1)>', true, NaN] }) })
  assert.deepEqual(archivedLines(T), ['Archived the review session of PR 500 (approved)'])
  assert.ok(!textOf(T.PrFollowPanel()).includes('onerror'))
  for (const archived of ['x', 5, { 0: 500 }, null, []]) {
    const o = await loaded({ scanBody: (n) => ({ ok: true, scannedAt: n, rows: [row(12)], archived }) })
    assert.deepEqual(archivedLines(o.T), [], JSON.stringify(archived))
  }
})

test('a scan without archived shows no archived element, and the next scan without it clears the lines of the one before', async () => {
  const { T } = await loaded({ scanBody: (n) => ({ ok: true, scannedAt: n, rows: [row(12)], ...(n === 1 ? { archived: [500] } : {}) }) })
  assert.deepEqual(archivedLines(T), ['Archived the review session of PR 500 (approved)'])
  await T.loadPrFollow(); await tick()
  assert.deepEqual(archivedLines(T), [])
  assert.equal(findAll(T.PrFollowPanel(), (n) => n.props?.['data-rq'] === 'follow-archived').length, 0)
  const none = await loaded({})
  assert.equal(findAll(none.T.PrFollowPanel(), (n) => n.props?.['data-rq'] === 'follow-archived').length, 0)
})

test('the archived lines show even when the scan found no rows', async () => {
  const { T } = await loaded({ scanBody: (n) => ({ ok: true, scannedAt: n, rows: [], archived: [5] }) })
  assert.deepEqual(archivedLines(T), ['Archived the review session of PR 5 (approved)'])
})

test('the archived lines come from the scan that follows a re-review as well', async () => {
  const { T } = await loaded({ scanBody: (n) => ({ ok: true, scannedAt: n, rows: [row(12)], ...(n === 2 ? { archived: [77] } : {}) }), rereview: async () => okJson({ ok: true, result: 'prompted' }) })
  assert.deepEqual(archivedLines(T), [])
  await T.rereviewPrFollow(12); await tick(); await tick(); await tick()
  assert.deepEqual(archivedLines(T), ['Archived the review session of PR 77 (approved)'])
})
