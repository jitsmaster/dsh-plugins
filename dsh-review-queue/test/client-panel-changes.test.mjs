// Commit-card detection, the "Changes" row of a commit confirmation card, and the diff view of the right panel.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadClient, need, el, findAll, textOf, okJson } from './client-todo-helpers.mjs'

const react = { createElement: el }
const plain = (v) => JSON.parse(JSON.stringify(v))
const load = (opts = {}) => loadClient({ react, globals: { AbortController, AbortSignal }, ...opts })
const GV = { DiffPanel: function DiffPanel() { return null } }
const withGv = (opts = {}) => load({ requireImpl: (spec) => { if (spec === 'dsh-git-view/client') return GV; throw new Error('unexpected ' + spec) }, ...opts })
const noGv = (opts = {}) => load({ requireImpl: () => { throw new Error('Cannot find module') }, ...opts })

const question = (text, over = {}) => ({ id: 'q1', type: 'question', sessionId: 's-1', payload: { questions: [{ id: 'a', header: '', question: text, options: [] }] }, ...over })
const permission = (payload, over = {}) => ({ id: 'p1', type: 'permission', sessionId: 's-1', payload, ...over })
const entry = (path, status = 'M', added = 1, deleted = 0) => ({ path, status, stats: { added, deleted } })
const snapOf = (status) => ({ ok: true, status: { ok: true, staged: [], changes: [], untracked: [], conflicts: [], ...status } })

test('cardText collects the question texts and the permission fields; other types give an empty string', () => {
  const { T } = load()
  need(T, 'cardText')
  const q = { type: 'question', payload: { questions: [{ header: 'HDR', question: 'QST', options: [{ label: 'LBL', description: 'DSC' }, { label: 'L2' }] }] } }
  const t = T.cardText(q)
  for (const w of ['HDR', 'QST', 'LBL', 'DSC', 'L2']) assert.ok(t.includes(w), w)
  const p = T.cardText({ type: 'permission', payload: { summary: 'SUM', detail: 'DET', toolName: 'TOOL', reason: 'RSN' } })
  for (const w of ['SUM', 'DET', 'TOOL', 'RSN']) assert.ok(p.includes(w), w)
  assert.equal(T.cardText({ type: 'todo', payload: { summary: 'commit' } }), '')
  assert.equal(T.cardText({ type: 'question' }), '')
})

test('isCommitCard: a question or permission of a session that mentions the word commit', () => {
  const { T } = load()
  need(T, 'isCommitCard')
  const rows = [
    [question('Commit these changes?'), true],
    [question('Shall I COMMIT now'), true],
    [question('The work was committed already'), false],
    [question('Pick a colour'), false],
    [question('Commit these changes?', { sessionId: undefined }), false],
    [{ id: 't', type: 'todo', sessionId: 's', title: 'commit it', payload: {} }, false],
    [permission({ toolName: 'Bash', summary: 'git commit -m "x"' }), true],
    [permission({ toolName: 'Bash', detail: 'git commit -m x', summary: 'ls' }), true],
    [permission({ toolName: 'Bash', summary: 'ls' }), false],
    [permission({ toolName: 'Bash', summary: 'git commit -m "x"' }, { sessionId: '' }), false],
  ]
  for (const [item, want] of rows) assert.equal(T.isCommitCard(item), want, JSON.stringify(item.payload))
})

test('changeLinks: merges the lists by path, sums stats, picks scope and status, sorts, caps', () => {
  const { T } = load()
  need(T, 'changeLinks')
  for (const bad of [undefined, null, { ok: false }, { ok: true }, { ok: true, status: { ok: false } }]) assert.equal(T.changeLinks(bad), undefined)
  assert.equal(T.changeLinks(snapOf({})), undefined, 'an empty merge has no row')
  const r = plain(T.changeLinks(snapOf({
    staged: [entry('b.js', 'A', 3, 1), entry('both.js', 'M', 2, 1)],
    changes: [entry('both.js', 'M', 4, 5), entry('a.js', 'D', 0, 7)],
    untracked: [entry('u.txt', '?', 9, 0), { path: 'a.js', status: '?' }],
    conflicts: [entry('c.js', 'U', 1, 1)],
  })))
  assert.deepEqual(r.files.map((f) => f.path), ['a.js', 'b.js', 'both.js', 'c.js', 'u.txt'])
  assert.equal(r.total, 5); assert.equal(r.more, 0)
  const by = Object.fromEntries(r.files.map((f) => [f.path, f]))
  assert.deepEqual(by['both.js'], { path: 'both.js', status: 'M', scope: 'all', added: 6, deleted: 6 })
  assert.equal(by['u.txt'].scope, 'untracked'); assert.equal(by['u.txt'].status, 'A'); assert.equal(by['u.txt'].added, 9)
  assert.equal(by['a.js'].scope, 'all', 'a path in untracked and another list is a tracked path'); assert.equal(by['a.js'].status, 'D')
  assert.equal(by['c.js'].status, 'U')
  assert.equal(by['b.js'].status, 'A')
  const many = plain(T.changeLinks(snapOf({ changes: Array.from({ length: 25 }, (_, i) => entry('f' + String(i).padStart(2, '0') + '.js')) })))
  assert.equal(many.files.length, 20); assert.equal(many.more, 5); assert.equal(many.total, 25)
  const small = plain(T.changeLinks(snapOf({ changes: [entry('x'), entry('y'), entry('z')] }), 2))
  assert.equal(small.files.length, 2); assert.equal(small.more, 1)
})

test('loadChanges fetches the snapshot of item.sessionId and stores the merged links', async () => {
  const calls = []
  const fetchImpl = async (url, init) => { calls.push([url, init]); return okJson(snapOf({ changes: [entry('src/a.js', 'M', 2, 1)] })) }
  const { T } = withGv({ fetchImpl })
  need(T, 'loadChanges')
  assert.deepEqual(plain(T.state.changes), {})
  await T.loadChanges(question('Commit these changes? ../../etc/passwd', { sessionId: 'a b/c' }), { fetchImpl })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], '/git-view/v1/snapshot?session=' + encodeURIComponent('a b/c'))
  assert.equal(calls[0][1].credentials, 'same-origin')
  assert.deepEqual(plain(T.state.changes.q1), { files: [{ path: 'src/a.js', status: 'M', scope: 'all', added: 2, deleted: 1 }], more: 0, total: 1 })
})

test('loadChanges is quiet on 429, a network error, ok:false and an unreadable body', async () => {
  const item = question('Commit these changes?')
  const cases = {
    429: async () => okJson({ busy: true }, 429),
    throws: async () => { throw new Error('offline') },
    notOk: async () => okJson({ ok: false, error: 'x' }),
    badBody: async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json') } }),
  }
  for (const [name, fetchImpl] of Object.entries(cases)) {
    const { T } = withGv()
    await T.loadChanges(item, { fetchImpl })
    assert.deepEqual(plain(T.state.changes), {}, name)
  }
})

test('loadChanges drops a stale entry when the new snapshot has no changes', async () => {
  const { T } = withGv()
  const item = question('Commit these changes?')
  await T.loadChanges(item, { fetchImpl: async () => okJson(snapOf({ changes: [entry('a.js')] })) })
  assert.ok(T.state.changes.q1)
  await T.loadChanges(item, { fetchImpl: async () => okJson(snapOf({})) })
  assert.equal('q1' in T.state.changes, false)
})

test('loadChanges does nothing without git-view or for a card that is not a commit card', async () => {
  let n = 0
  const fetchImpl = async () => { n++; return okJson(snapOf({ changes: [entry('a.js')] })) }
  await noGv().T.loadChanges(question('Commit these changes?'), { fetchImpl })
  const { T } = withGv()
  await T.loadChanges(question('Pick a colour'), { fetchImpl })
  await T.loadChanges(question('Commit these changes?', { sessionId: undefined }), { fetchImpl })
  assert.equal(n, 0)
  assert.deepEqual(plain(T.state.changes), {})
})

test('ChangesRow renders nothing without data', () => {
  const { T } = withGv()
  need(T, 'ChangesRow')
  assert.equal(T.ChangesRow({ item: question('Commit these changes?') }), null)
})

test('ChangesRow lists the files with their stats, one link each, and the count', () => {
  const { T } = withGv()
  T.set({ changes: { q1: plain(T.changeLinks(snapOf({ changes: [entry('src/a.js', 'M', 2, 1)], untracked: [entry('docs/new.md', '?', 5, 0)] }))) } })
  const row = T.ChangesRow({ item: question('Commit these changes?') })
  assert.equal(row.props['data-changes'], 'q1')
  assert.match(row.props.className, /\brq-changes\b/)
  const text = textOf(row)
  assert.match(text, /Changes \(2 files\)/)
  const links = findAll(row, (n) => n.type === 'button')
  assert.deepEqual(plain(links.map((b) => textOf(b))), ['new.md +5 −0', 'a.js +2 −1'])
  assert.deepEqual(plain(links.map((b) => b.props.title)), ['docs/new.md', 'src/a.js'])
  T.set({ changes: { q1: { files: [{ path: 'one.js', status: 'M', scope: 'all', added: 1, deleted: 0 }], more: 0, total: 1 } } })
  assert.match(textOf(T.ChangesRow({ item: question('Commit these changes?') })), /Changes \(1 file\)/)
})

test('ChangesRow caps at 20 links and says how many more', () => {
  const { T } = withGv()
  T.set({ changes: { q1: plain(T.changeLinks(snapOf({ changes: Array.from({ length: 25 }, (_, i) => entry('f' + String(i).padStart(2, '0') + '.js')) }))) } })
  const row = T.ChangesRow({ item: question('Commit these changes?') })
  assert.equal(findAll(row, (n) => n.type === 'button').length, 20)
  assert.match(textOf(row), /Changes \(25 files\)/)
  assert.match(textOf(row), /and 5 more/)
})

test('clicking a file link opens the diff view with that file own scope and status, the session and the item', () => {
  const { T } = withGv()
  const item = question('Commit these changes?', { sessionId: 'sess/1' })
  T.set({ changes: { q1: plain(T.changeLinks(snapOf({ changes: [entry('a.js', 'D', 0, 3)], untracked: [entry('new.txt', '?', 4, 0)] }))) } })
  const links = findAll(T.ChangesRow({ item }), (n) => n.type === 'button')
  links[1].props.onClick()
  assert.equal(T.state.panel.open, true)
  assert.equal(T.state.panel.view, 'diff')
  const p = plain(T.state.panel.params)
  assert.equal(p.sessionId, 'sess/1'); assert.equal(p.itemId, 'q1'); assert.equal(p.path, 'new.txt'); assert.equal(p.scope, 'untracked'); assert.equal(p.status, 'A')
  assert.deepEqual(p.files.map((f) => f.path), ['a.js', 'new.txt'])
  links[0].props.onClick()
  const p0 = plain(T.state.panel.params)
  assert.equal(p0.path, 'a.js'); assert.equal(p0.scope, 'all'); assert.equal(p0.status, 'D')
})

test('Card shows the Changes row on the detail card of a commit card only', () => {
  const { T } = withGv({ react: { createElement: el, useState: (v) => [typeof v === 'function' ? v() : v, () => {}] } })
  T.set({ changes: { q1: { files: [{ path: 'a.js', status: 'M', scope: 'all', added: 1, deleted: 0 }], more: 0, total: 1 } } })
  const rows = (props) => findAll(T.Card(props), (n) => n.type === T.ChangesRow)
  const commit = question('Commit these changes?', { position: 1, createdAt: 1 })
  assert.equal(rows({ item: commit, forceFull: true }).length, 1)
  assert.equal(rows({ item: commit, forceFull: false }).length, 0, 'list-side card')
  assert.equal(rows({ item: question('Pick a colour', { position: 1, createdAt: 1 }), forceFull: true }).length, 0)
})

test('the "diff" panel view is registered at load with a title from the path', () => {
  const { T } = withGv()
  T.openPanel('diff', { itemId: 'q1', path: 'src/a.js' })
  const tree = T.PanelPane()
  assert.match(textOf(findAll(tree, (n) => /\brq-panel-h\b/.test(n.props?.className ?? ''))[0]), /src\/a\.js/)
  assert.equal(findAll(tree, (n) => n.type === T.DiffPanelView).length, 1)
  T.openPanel('diff', { itemId: 'q1' })
  assert.match(textOf(findAll(T.PanelPane(), (n) => /\brq-panel-h\b/.test(n.props?.className ?? ''))[0]), /Diff/)
})

test('DiffPanelView says the view is not available without git-view', () => {
  const { T } = noGv()
  need(T, 'DiffPanelView')
  assert.match(textOf(T.DiffPanelView({ params: { sessionId: 's', path: 'a.js', files: [] } })), /This view is not available/)
})

test('DiffPanelView renders git-view DiffPanel in split mode and a switcher with one button per file', () => {
  const { T } = withGv()
  const files = [{ path: 'a.js', status: 'M', scope: 'all', added: 1, deleted: 0 }, { path: 'n.txt', status: 'A', scope: 'untracked', added: 2, deleted: 0 }]
  const tree = T.DiffPanelView({ params: { sessionId: 's/1', itemId: 'q1', path: 'a.js', scope: 'all', status: 'M', files } })
  const dp = findAll(tree, (n) => n.type === GV.DiffPanel)
  assert.equal(dp.length, 1)
  assert.equal(dp[0].props.diffMode, 'split')
  assert.equal(dp[0].props.sessionId, 's/1'); assert.equal(dp[0].props.path, 'a.js'); assert.equal(dp[0].props.scope, 'all'); assert.equal(dp[0].props.status, 'M')
  assert.equal(typeof dp[0].props.onBack, 'function')
  dp[0].props.onBack()
  assert.equal(T.state.panel.open, false, 'Back closes the panel')
  const buttons = findAll(tree, (n) => n.type === 'button')
  assert.equal(buttons.length, 2)
  assert.deepEqual(buttons.map((b) => b.props['aria-pressed']), [true, false])
})

test('a switcher button opens the same panel on the other file, keeping session and item', () => {
  const { T } = withGv()
  const files = [{ path: 'a.js', status: 'M', scope: 'all', added: 1, deleted: 0 }, { path: 'n.txt', status: 'A', scope: 'untracked', added: 2, deleted: 0 }]
  const tree = T.DiffPanelView({ params: { sessionId: 's1', itemId: 'q1', path: 'a.js', scope: 'all', status: 'M', files } })
  findAll(tree, (n) => n.type === 'button')[1].props.onClick()
  const p = plain(T.state.panel.params)
  assert.equal(T.state.panel.view, 'diff')
  assert.equal(p.sessionId, 's1'); assert.equal(p.itemId, 'q1'); assert.equal(p.path, 'n.txt'); assert.equal(p.scope, 'untracked'); assert.equal(p.status, 'A')
  assert.equal(p.files.length, 2)
})

test('the CSS has the Changes row rules', () => {
  const { T } = load()
  assert.match(T.CSS, /\.rq-changes\{display:flex;flex-direction:column;align-items:flex-start;gap:2px;margin:8px 0\}/)
  assert.match(T.CSS, /\.rq-file\{font-family:ui-monospace,Consolas,monospace\}/)
})

test('ChangesRow loads the changes of its card from an effect keyed on the card id', async () => {
  const effects = []
  const calls = []
  const { T } = withGv({ react: { createElement: el, useEffect: (fn, deps) => effects.push({ fn, deps }) }, fetchImpl: async (url) => { calls.push(url); return okJson(snapOf({ changes: [entry('a.js')] })) } })
  T.ChangesRow({ item: question('Commit these changes?', { sessionId: 'sess/1' }) })
  assert.equal(effects.length, 1)
  assert.deepEqual(plain(effects[0].deps), ['q1'])
  effects[0].fn()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(calls, ['/git-view/v1/snapshot?session=sess%2F1'])
  assert.equal(plain(T.state.changes.q1).total, 1)
})

test('Card also shows the Changes row when a list-side card is expanded (the narrow layout)', () => {
  const { T } = withGv({ react: { createElement: el, useState: (v) => [typeof v === 'function' ? v() : v, () => {}] } })
  const commit = question('Commit these changes?', { position: 1, createdAt: 1 })
  T.set({ expanded: { q1: true } })
  assert.equal(findAll(T.Card({ item: commit }), (n) => n.type === T.ChangesRow).length, 1)
})

test('a file link selects its card, so the panel belongs to the displayed card', () => {
  const { T } = withGv()
  T.set({ changes: { q1: plain(T.changeLinks(snapOf({ changes: [entry('a.js')] }))) }, selected: 'other' })
  findAll(T.ChangesRow({ item: question('Commit these changes?') }), (n) => n.type === 'button')[0].props.onClick()
  assert.equal(T.state.selected, 'q1')
  assert.equal(T.state.panel.open, true)
})

test('two loads of the same card at once share one snapshot request', async () => {
  const calls = []
  let release
  const gate = new Promise((r) => { release = r })
  const { T } = withGv({ fetchImpl: async (url) => { calls.push(url); await gate; return okJson(snapOf({ changes: [entry('a.js')] })) } })
  const item = question('Commit these changes?')
  const a = T.loadChanges(item), b = T.loadChanges(item)
  release()
  await Promise.all([a, b])
  assert.equal(calls.length, 1)
  await T.loadChanges(item)
  assert.equal(calls.length, 2, 'once the first load is done a new one fetches again')
})
