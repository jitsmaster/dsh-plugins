// The queue client reaches git-view's DiffPanel through the module table (require("dsh-git-view/client")); loadGitView hides a missing package.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadClient, need } from './client-todo-helpers.mjs'

const SPEC = 'dsh-git-view/client'

test('loadGitView returns the module the table gives for dsh-git-view/client', () => {
  const gitView = { DiffPanel: () => null }
  const asked = []
  const { T } = loadClient({ requireImpl: (spec) => { asked.push(spec); if (spec === SPEC) return gitView; throw new Error('unexpected ' + spec) } })
  need(T, 'loadGitView')
  assert.equal(T.loadGitView(), gitView)
  assert.ok(asked.includes(SPEC))
})

test('loadGitView returns undefined when the require throws (package not installed)', () => {
  const { T } = loadClient({ requireImpl: (spec) => { throw new Error('Cannot find module ' + spec) } })
  need(T, 'loadGitView')
  assert.equal(T.loadGitView(), undefined)
})

test('loadGitView returns undefined when the module has no DiffPanel function', () => {
  for (const mod of [{}, { DiffPanel: 'x' }, undefined, null]) {
    const { T } = loadClient({ requireImpl: (spec) => (spec === SPEC ? mod : undefined) })
    need(T, 'loadGitView')
    assert.equal(T.loadGitView(), undefined)
  }
})

test('package.json declares dsh-git-view/client as an external client edge and keeps inject', () => {
  const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'))
  assert.deepEqual(pkg.dsh.client.external, [SPEC])
  assert.deepEqual(pkg.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-conversation'])
})
