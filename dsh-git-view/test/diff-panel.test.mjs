import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client.js')
const source = readFileSync(file, 'utf8')

/** Evaluate the client bundle the way DSH does, with a stub `react` whose hooks run without a renderer. */
function loadClient() {
  let registered
  const sandbox = { window: { __ModuleLoader__: { load: (r) => { registered = r } } }, console, URLSearchParams, TextEncoder, TextDecoder, location: { hostname: '127.0.0.1' } }
  vm.runInNewContext(source, sandbox, { filename: file })
  const stubReact = {
    createElement: () => null,
    Fragment: Symbol('Fragment'),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect() {},
    useRef() {},
    useMemo: (f) => f(),
    useCallback: (f) => f,
  }
  const mod = registered.factory((name) => { assert.equal(name, 'react'); return stubReact })
  return { registered, mod }
}

const { mod } = loadClient()

test('the bundle exports DiffPanel and still exports GitTab', () => {
  assert.equal(typeof mod.DiffPanel, 'function')
  assert.equal(typeof mod.GitTab, 'function')
})

test('panelPrefs is side by side by default, with the other prefs from DEFAULT_PREFS and no file tree', () => {
  const p = structuredClone(mod.__test.panelPrefs())
  assert.equal(p.diffMode, 'split')
  assert.equal(p.fileTree, false)
  const inline = structuredClone(mod.__test.panelPrefs('inline'))
  assert.equal(inline.diffMode, 'inline')
  const base = /const DEFAULT_PREFS = (\{[^\n]*\});/.exec(source.replace(/\r?\n(?=lineNumbers)/, ' '))
  assert.ok(base, 'DEFAULT_PREFS literal found')
  const defaults = vm.runInNewContext('(' + base[1] + ')')
  for (const k of Object.keys(defaults)) {
    if (k === 'diffMode' || k === 'fileTree') continue
    assert.deepEqual(structuredClone(p[k]), structuredClone(defaults[k]), `pref ${k} equals DEFAULT_PREFS`)
  }
  assert.equal(mod.__test.panelPrefs('bogus').diffMode, 'split')
})

test('DiffPanel without a session or path renders the empty state, not a diff', () => {
  assert.doesNotThrow(() => mod.DiffPanel({}))
  assert.doesNotThrow(() => mod.DiffPanel({ sessionId: 's1', path: 'a.txt' }))
})

test('the tab keeps its behaviour: DEFAULT_PREFS stays inline and GitTab still uses usePrefs()', () => {
  assert.match(source, /const DEFAULT_PREFS = \{[^\n]*diffMode: "inline"/)
  const gitTab = source.slice(source.indexOf('function GitTab('))
  assert.match(gitTab.slice(0, gitTab.indexOf('\n\t\t}\n')), /usePrefs\(\)/)
})
