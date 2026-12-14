import test from 'node:test'
import assert from 'node:assert/strict'
import { lineDiff, renderReport, reportName } from '../report.js'

test('lineDiff marks added, removed and unchanged lines', () => {
  assert.equal(lineDiff('a\nb\nc', 'a\nx\nc'), '  a\n- b\n+ x\n  c')
  assert.equal(lineDiff('', 'a\nb'), '+ a\n+ b')
  assert.equal(lineDiff('a\nb', ''), '- a\n- b')
})

test('reportName is a sortable, file-safe timestamp with milliseconds', () => {
  assert.equal(reportName(Date.UTC(2026, 11, 14, 9, 8, 7, 123)), 'dream-20261214-090807-123.md')
  assert.equal(reportName(Date.UTC(2026, 11, 14, 9, 8, 7, 5)), 'dream-20261214-090807-005.md')
  assert.notEqual(reportName(1000), reportName(1001))
  assert.match(reportName(1000).replace(/\.md$/, ''), /^dream-[0-9-]+$/)
})

const base = () => ({
  startedAt: Date.UTC(2026, 11, 14), model: 'claude-sonnet-5-5', since: Date.UTC(2026, 11, 1),
  gathered: { sessions: [{ id: 's1', title: 'Fix tests' }], skipped: { delegated: 2, empty: 0, unreadable: 0, excluded: 1 }, chars: 321 },
  gate: { ok: false, reason: 'only 3 session(s) since the last dream (needs 5)' },
  existing: [{ file: 'testing.md', content: 'Run tests.' }],
  result: { changes: [], dropped: [] },
})

test('the report says nothing was applied and lists the run facts', () => {
  const md = renderReport(base())
  assert.match(md, /Dry run: nothing was applied/)
  assert.match(md, /Model: claude-sonnet-5-5/)
  assert.match(md, /Sessions read: 1 \(321 characters/)
  assert.match(md, /2 delegated/)
  assert.match(md, /gates would say: no \(only 3 session/)
  assert.match(md, /Proposed changes \(0\)/)
})

test('a change shows its diff against the existing file and its quoted evidence with session title', () => {
  const b = base()
  b.result.changes = [{ op: 'update', file: 'testing.md', title: 'Testing', description: 'how to test', content: 'Run tests.\nUse node --test.', reason: 'new fact', evidence: [{ sessionId: 's1', role: 'user', quote: 'use node --test\nalways' }] }]
  b.result.dropped = [{ reason: 'unsafe file name "../x.md"', change: { op: 'add', file: '../x.md' } }, { reason: 'bad json', change: undefined }]
  const md = renderReport({ ...b, instructions: 'focus on tests' })
  assert.match(md, /### 1\. UPDATE `testing.md`: Testing/)
  assert.match(md, /```diff\n {2}Run tests\.\n\+ Use node --test\.\n```/)
  assert.match(md, /user message in session `s1` \(Fix tests\)/)
  assert.match(md, /> use node --test\n> always/)
  assert.match(md, /Steering instructions: focus on tests/)
  assert.match(md, /Dropped \(2\)/)
  assert.match(md, /- add \.\.\/x\.md: unsafe file name/)
  assert.match(md, /- whole answer: bad json/)
})

test('content containing code fences does not break the diff block', () => {
  const b = base()
  b.result.changes = [{ op: 'add', file: 'new-one.md', title: 'N', description: '', content: 'x\n```js\ny\n```', reason: '', evidence: [{ sessionId: 's1', role: 'user', quote: 'some quote here' }] }]
  assert.match(renderReport(b), /````diff\n/)
})
