import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client.js')
const source = readFileSync(file, 'utf8')

let fetchImpl = () => { throw new Error('fetch not stubbed') }

/**
 * Evaluate the client bundle the way DSH does, with a stub `react` whose hooks run without a renderer.
 * `extraTest` names internal helpers to expose on __test for this load only (the shipped export list stays as it is).
 */
function loadClient(extraTest, react) {
  let registered
  const sandbox = {
    window: { __ModuleLoader__: { load: (r) => { registered = r } } },
    console, URLSearchParams, TextEncoder, TextDecoder, setTimeout, clearTimeout, AbortController,
    location: { hostname: '127.0.0.1' },
    document: {}, // loadMonaco's default `doc` parameter is evaluated on every call, cached or not
    fetch: (...a) => fetchImpl(...a),
  }
  const src = extraTest ? source.replace('exports.__test = {', `exports.__test = { ${extraTest}, `) : source
  vm.runInNewContext(src, sandbox, { filename: file })
  const stubReact = react ?? {
    createElement: () => null,
    Fragment: Symbol('Fragment'),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect() {},
    useRef() {},
    useMemo: (f) => f(),
    useCallback: (f) => f,
  }
  const mod = registered.factory((name) => { assert.equal(name, 'react'); return stubReact })
  return { registered, mod, sandbox }
}

const { mod } = loadClient()
/** Values built inside the bundle's realm have other prototypes; clone them so deepEqual compares data only. */
const plain = (v) => structuredClone(v)

test('isEditableScope: only unstaged, untracked and all', () => {
  const { isEditableScope: e } = mod.__test
  assert.deepEqual(['unstaged', 'untracked', 'all', 'staged', 'commit', 'branch', 'conflict', undefined].map(e), [true, true, true, false, false, false, false, false])
})

test('isEditableScope is not fooled by Object.prototype names', () => {
  const { isEditableScope: e } = mod.__test
  assert.deepEqual(['constructor', 'toString', '__proto__'].map(e), [false, false, false])
})

test('monacoLanguageFor maps extensions and falls back to plaintext', () => {
  const f = mod.__test.monacoLanguageFor
  assert.deepEqual([f('a/b.ts'), f('x.JS'), f('r.md'), f('p.PS1'), f('Dockerfile'), f('noext'), f('x.constructor')], ['typescript', 'javascript', 'markdown', 'powershell', 'dockerfile', 'plaintext', 'plaintext'])
  assert.deepEqual([f('C:\\src\\a.cs'), f('.gitignore'), f('dir.d/Dockerfile')], ['csharp', 'plaintext', 'dockerfile'])
})

test('changeIndex counts the change at or before the cursor line, 0 when before the first', () => {
  const c = [{ modifiedStartLineNumber: 3, modifiedEndLineNumber: 4 }, { modifiedStartLineNumber: 10, modifiedEndLineNumber: 0 }]
  const f = (cs, l) => plain(mod.__test.changeIndex(cs, l))
  assert.deepEqual([f(c, 1), f(c, 3), f(c, 9), f(c, 10), f(c, 50), f([], 5)], [{ index: 0, total: 2 }, { index: 1, total: 2 }, { index: 1, total: 2 }, { index: 2, total: 2 }, { index: 2, total: 2 }, { index: 0, total: 0 }])
})

test('confirmDiscard asks only when there are unsaved edits', () => {
  const f = mod.__test.confirmDiscard
  assert.equal(f(false, () => { throw new Error('asked') }), true)
  assert.equal(f(true, () => false), false)
  assert.equal(f(true, () => true), true)
  const asked = []
  f(true, (m) => { asked.push(m); return true })
  assert.deepEqual(asked, ['Discard your unsaved edits?'])
})

// ---- loadMonaco ----

/** A fake page: appendChild on head "loads" the script the way `behavior` says. */
function fakePage(behavior) {
  const scripts = []
  const fakeMonaco = { fake: true }
  const calls = { config: [], require: [] }
  const win = {}
  win.require = (deps, ok, fail) => {
    calls.require.push(deps)
    if (behavior === 'require-fails') fail(new Error('boom'))
    else ok()
  }
  win.require.config = (c) => { calls.config.push(c) }
  win.monaco = fakeMonaco
  const doc = {
    createElement: (tag) => { const s = { tag }; scripts.push(s); return s },
    head: {
      appendChild: (s) => {
        if (behavior === 'load' || behavior === 'require-fails') queueMicrotask(() => s.onload())
        else if (behavior === 'error') queueMicrotask(() => s.onerror())
        else if (behavior === 'throws') { win.require = undefined; queueMicrotask(() => s.onload()) }
      },
    },
  }
  return { win, doc, scripts, calls, fakeMonaco }
}

test('loadMonaco resolves once, caches the promise and rejects on timeout or script error so the classic diff can show', async () => {
  const { loadMonaco } = mod.__test
  const base = '/git-view/vendor/monaco-0.58.0/vs'

  // success: one script tag for two calls, same promise, resolves to win.monaco
  const ok = fakePage('load')
  const p1 = loadMonaco({ win: ok.win, doc: ok.doc, base, timeoutMs: 1000 })
  const p2 = loadMonaco({ win: ok.win, doc: ok.doc, base, timeoutMs: 1000 })
  assert.equal(p1, p2)
  assert.equal(await p1, ok.fakeMonaco)
  assert.equal(ok.scripts.length, 1)
  assert.equal(ok.scripts[0].tag, 'script')
  assert.equal(ok.scripts[0].src, base + '/loader.js')
  assert.deepEqual(plain(ok.calls.config), [{ paths: { vs: base } }])
  assert.deepEqual(plain(ok.calls.require), [['vs/editor/editor.main']])
  assert.equal(await loadMonaco({ win: ok.win, doc: ok.doc, base }), ok.fakeMonaco, 'a later call reuses the cached load')
  assert.equal(ok.scripts.length, 1)

  // a script that never loads rejects after timeoutMs; a retry creates a new tag
  const slow = fakePage('never')
  await assert.rejects(loadMonaco({ win: slow.win, doc: slow.doc, base, timeoutMs: 20 }), /timed out/)
  assert.equal(slow.scripts.length, 1)
  assert.equal(slow.win.__dshGitViewMonaco, undefined, 'the failed load is not cached')
  await assert.rejects(loadMonaco({ win: slow.win, doc: slow.doc, base, timeoutMs: 20 }), /timed out/)
  assert.equal(slow.scripts.length, 2, 'the retry appended a new script tag')

  // script error event
  const bad = fakePage('error')
  await assert.rejects(loadMonaco({ win: bad.win, doc: bad.doc, base, timeoutMs: 1000 }), /failed to load/)
  assert.equal(bad.win.__dshGitViewMonaco, undefined)

  // loader.js present but the editor bundle fails to start
  const noStart = fakePage('require-fails')
  // (the fake's Error comes from another realm, so the loader wraps it in its own message)
  await assert.rejects(loadMonaco({ win: noStart.win, doc: noStart.doc, base, timeoutMs: 1000 }), /failed to start/)

  // loader.js loaded without defining require
  const noRequire = fakePage('throws')
  await assert.rejects(loadMonaco({ win: noRequire.win, doc: noRequire.doc, base, timeoutMs: 1000 }))
})

test('a late load event after the timeout does not resolve or throw', async () => {
  const { loadMonaco } = mod.__test
  const page = fakePage('never')
  await assert.rejects(loadMonaco({ win: page.win, doc: page.doc, base: '/b', timeoutMs: 10 }), /timed out/)
  assert.doesNotThrow(() => page.scripts[0].onload())
  assert.equal(page.calls.require.length, 1, 'require ran, but the settled promise ignores the result')
})

// ---- disableLanguageServices (internal, exposed for this load only) ----

test('disableLanguageServices switches every worker-backed language service off and tolerates missing or throwing namespaces', () => {
  const { mod: m2 } = loadClient('disableLanguageServices')
  const seen = []
  const ns = (name, throws) => ({ setModeConfiguration: (c) => { seen.push([name, plain(c)]); if (throws) throw new Error('unknown key') } })
  const monaco = { languages: { typescript: { typescriptDefaults: ns('ts'), javascriptDefaults: ns('js', true) }, json: { jsonDefaults: ns('json') }, css: { cssDefaults: ns('css') } } }
  assert.doesNotThrow(() => m2.__test.disableLanguageServices(monaco))
  assert.deepEqual(seen.map((s) => s[0]), ['ts', 'js', 'json', 'css'])
  for (const [, cfg] of seen) {
    assert.equal(cfg.completionItems, false)
    assert.equal(cfg.diagnostics, false)
    assert.equal(cfg.hovers, false)
    assert.equal(Object.values(cfg).some((v) => v !== false), false, 'every key is off')
  }
  assert.doesNotThrow(() => m2.__test.disableLanguageServices({ languages: {} }))
})

// ---- postSave ----

test('postSave posts the JSON body to /v1/save for the session and returns status plus the parsed answer', async () => {
  const { postSave } = mod.__test
  const calls = []
  fetchImpl = async (url, init) => { calls.push([url, init]); return { status: 200, json: async () => ({ ok: true, sha256: 'abc', size: 3 }) } }
  const r = plain(await postSave('s 1', { path: 'a b.txt', content: 'x', expectedSha256: 'h', force: false }))
  assert.deepEqual(r, { status: 200, ok: true, sha256: 'abc', size: 3 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], '/git-view/v1/save?session=s%201')
  assert.equal(calls[0][1].method, 'POST')
  assert.equal(calls[0][1].headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0][1].body), { path: 'a b.txt', content: 'x', expectedSha256: 'h', force: false })
})

test('postSave keeps the 409 conflict payload and turns a non-JSON answer into an error with the status', async () => {
  const { postSave } = mod.__test
  fetchImpl = async () => ({ status: 409, json: async () => ({ ok: false, conflict: true, current: { content: 'disk', sha256: 'd' } }) })
  assert.deepEqual(plain(await postSave('s', { path: 'a' })), { status: 409, ok: false, conflict: true, current: { content: 'disk', sha256: 'd' } })
  fetchImpl = async () => ({ status: 413, json: async () => { throw new SyntaxError('not json') } })
  assert.deepEqual(plain(await postSave('s', { path: 'a' })), { status: 413, ok: false, error: 'HTTP 413' })
})

// ---- pure helpers behind the component (internal, exposed for this load only) ----

test('diffEditorOptions maps the prefs to Monaco options (used for creation and for updateOptions)', () => {
  const { mod: m2 } = loadClient('diffEditorOptions')
  const f = (p) => plain(m2.__test.diffEditorOptions(p))
  assert.deepEqual(f({ diffMode: 'split', wrap: true, lineNumbers: true, ws: false, full: false }),
    { renderSideBySide: true, wordWrap: 'on', lineNumbers: 'on', ignoreTrimWhitespace: false, hideUnchangedRegions: { enabled: true } })
  assert.deepEqual(f({ diffMode: 'inline', wrap: false, lineNumbers: false, ws: true, full: true }),
    { renderSideBySide: false, wordWrap: 'off', lineNumbers: 'off', ignoreTrimWhitespace: true, hideUnchangedRegions: { enabled: false } })
})

test('nextChangeLine is the goToDiff fallback: next/previous change line with wrap-around', () => {
  const { mod: m2 } = loadClient('nextChangeLine')
  const f = m2.__test.nextChangeLine
  const c = [{ modifiedStartLineNumber: 3 }, { modifiedStartLineNumber: 10 }]
  assert.deepEqual([f(c, 1, 'next'), f(c, 3, 'next'), f(c, 10, 'next'), f(c, 11, 'next')], [3, 10, 3, 3])
  assert.deepEqual([f(c, 11, 'previous'), f(c, 10, 'previous'), f(c, 3, 'previous'), f(c, 1, 'previous')], [10, 3, 10, 10])
  assert.equal(f([], 5, 'next'), undefined)
  assert.equal(f([{ modifiedStartLineNumber: 0 }], 5, 'previous'), 1, 'a deletion at the top reports line 0: clamp to line 1')
})

// ---- source-level checks (the component itself needs a browser: verified by the Task 5 live check) ----

const fnBody = (name) => {
  const start = source.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `${name} exists`)
  const next = source.indexOf('\n\t\tfunction ', start + 10)
  const section = source.indexOf('\n\t\t// ====', start + 10)
  const end = [next, section].filter((i) => i > 0).reduce((a, b) => Math.min(a, b), Infinity)
  return source.slice(start, end)
}

test('the single-file DiffView falls back to the classic renderer when Monaco is unavailable (source check)', () => {
  assert.match(source, /function ClassicDiffView\(/)
  assert.match(source, /function DiffView\(\{[^}]*\}\) \{[\s\S]*?ClassicDiffView/)
})

test('multi-file View all still renders the classic renderer', () => { assert.match(source, /spec\.mode === "multi"[\s\S]{0,80}ClassicDiffView/) })

test('the classic renderer shows the fallback banner above its body', () => {
  assert.match(fnBody('ClassicDiffView'), /h\("div", \{ className: "gv-dv-body" \},\s*banner \? h\("div", \{ className: "gv-banner warn" \}, banner\) : null,/)
})

test('image files and View all never go through Monaco; a failed load or an unsupported file shows the classic renderer with a note', () => {
  const dv = fnBody('DiffView')
  assert.match(dv, /spec\.mode === "multi" \|\| !spec\.file \|\| IMAGE_EXT\.test\(spec\.file\.path\)\) return h\(ClassicDiffView, props\)/)
  assert.match(dv, /return h\(SingleFileDiff, props\)/)
  const sf = fnBody('SingleFileDiff')
  assert.match(sf, /loadMonaco\(\)\.then/)
  assert.match(sf, /disableLanguageServices\(m\)/)
  assert.match(sf, /ClassicDiffView, \{ \.\.\.props, banner: note \}/)
  assert.match(sf, /h\(MonacoDiff, \{ \.\.\.props, onFallback:/)
  assert.match(sf, /Editor unavailable/)
})

test('MonacoDiff loads the sides with a 429 retry and falls back on any failure (source check)', () => {
  const b = fnBody('MonacoDiff')
  assert.match(b, /getJson\("\/v1\/sides", \{ session: params\.session, scope: spec\.scope, sha: spec\.sha, path: spec\.file\.path, origPath: spec\.file\.origPath \}, ctrl\.signal, true\)/)
  assert.match(b, /!sides\.ok/)
  const map = /const SIDES_FALLBACK = \{[\s\S]*?\n\t\t\};/.exec(source)
  assert.ok(map, 'fallback sentence per reason')
  for (const reason of ['binary', 'too-large', 'not-utf8']) assert.match(map[0], new RegExp(`"?${reason}"?:`))
  assert.match(b, /Object\.hasOwn\(SIDES_FALLBACK, sides\.reason\)/)
  assert.match(b, /fallbackRef\.current\(/)
  assert.match(b, /catch \(e\)/, 'a thrown load error (429 after the retry, network) also falls back')
})

test('MonacoDiff ignores stale results and disposes the editor and both models (source check)', () => {
  const b = fnBody('MonacoDiff')
  assert.match(b, /new AbortController\(\)/)
  assert.match(b, /ctrl\.abort\(\)/)
  assert.match(b, /if \(!alive\) return/)
  assert.match(b, /\.dispose\(\)[\s\S]*\.dispose\(\)[\s\S]*\.dispose\(\)/)
  assert.match(b, /const lang = monacoLanguageFor\(path\);/)
  assert.match(b, /createModel\(sides\.original\.text \|\| "", lang\)/)
  assert.match(b, /createModel\(sides\.modified\.text \|\| "", lang\)/)
  assert.match(b, /setModel\(\{ original: r\.original, modified: r\.modified \}\)/)
})

test('MonacoDiff creates the diff editor with the specified options and updates prefs without re-creating it (source check)', () => {
  const b = fnBody('MonacoDiff')
  assert.match(b, /createDiffEditor\(box\.current, \{ \.\.\.diffEditorOptions\(prefsRef\.current\), originalEditable: false, readOnly: !r\.editable, automaticLayout: true, scrollBeyondLastLine: false, theme: isDarkTheme\(\) \? "vs-dark" : "vs" \}\)/)
  assert.match(b, /updateOptions\(diffEditorOptions\(prefs\)\)/)
  // the creation effect is keyed on the file, never on prefs
  assert.match(b, /\}, \[params\.session, spec\.scope, spec\.sha, path, spec\.file\.origPath\]\);/)
  assert.match(source, /function diffEditorOptions\(prefs\) \{[\s\S]*?renderSideBySide: prefs\.diffMode === "split"[\s\S]*?wordWrap: prefs\.wrap \? "on" : "off"[\s\S]*?lineNumbers: prefs\.lineNumbers \? "on" : "off"[\s\S]*?ignoreTrimWhitespace: !!prefs\.ws[\s\S]*?hideUnchangedRegions: \{ enabled: !prefs\.full \}/)
})

test('MonacoDiff wires change navigation: counter, buttons, F7 / Shift+F7 and the goToDiff fallback (source check)', () => {
  const b = fnBody('MonacoDiff')
  assert.match(b, /onDidUpdateDiff/)
  assert.match(b, /onDidChangeCursorPosition/)
  assert.match(b, /changeIndex\(/)
  assert.match(b, /title: "Previous change"/)
  assert.match(b, /title: "Next change"/)
  assert.match(b, /No changes/)
  assert.match(b, /KeyCode\.F7/)
  assert.match(b, /KeyMod\.Shift \| [\w.]*KeyCode\.F7/)
  assert.match(b, /typeof [\w.]+\.goToDiff === "function"/)
  assert.match(b, /getLineChanges\(\)/)
  assert.match(b, /revealLineInCenter/)
})

test('MonacoDiff guards Back and previous/next file with confirmDiscard, and warns on page unload while dirty (source check)', () => {
  const b = fnBody('MonacoDiff')
  assert.match(b, /confirmDiscard\(dirty, window\.confirm\)/)
  assert.match(b, /guarded\(onBack\)/)
  assert.match(b, /guarded\(\(\) => onNavigate\(sib\[idx - 1\]\)\)/)
  assert.match(b, /guarded\(\(\) => onNavigate\(sib\[idx \+ 1\]\)\)/)
  assert.match(b, /title: "Previous file"/)
  assert.match(b, /title: "Next file"/)
  assert.match(b, /addEventListener\("beforeunload"/)
  assert.match(b, /removeEventListener\("beforeunload"/)
  assert.match(b, /\u25CF/, 'dirty marker')
})

test('MonacoDiff saves through postSave with the loaded hash, answers conflicts with Overwrite / Reload / Keep editing (source check)', () => {
  const b = fnBody('MonacoDiff')
  assert.match(b, /postSave\(params\.session, \{ path, content, expectedSha256: r\.hash, force \}\)/)
  assert.match(b, /KeyMod\.CtrlCmd \| [\w.]*KeyCode\.KeyS/)
  assert.match(b, /disabled: !dirty \|\| !editable \|\| saving/)
  assert.match(b, /This file changed on disk since the diff loaded\./)
  for (const label of ['Overwrite', 'Reload', 'Keep editing']) assert.match(b, new RegExp(`"${label}"`))
  assert.match(b, /status === 409/)
  assert.match(b, /gv-banner bad/)
  assert.match(b, /"Saved"/)
  assert.match(b, /Read-only/)
})

test('the new CSS rules exist and the bundle exports exactly the documented helpers', () => {
  for (const sel of ['.gv-dv-editor{', '.gv-dv-count', '.gv-banner-acts', '.gv-banner.ok']) assert.ok(mod.__test.CSS.includes(sel), sel)
  assert.deepEqual(['isEditableScope', 'monacoLanguageFor', 'changeIndex', 'confirmDiscard', 'loadMonaco', 'postSave'].filter((k) => typeof mod.__test[k] !== 'function'), [])
})

// ---- MonacoDiff behaviour: the real component code run on a tiny hooks runtime with a fake Monaco (no browser) ----

function makeRuntime() {
  let cur
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    Fragment: Symbol('Fragment'),
    useState: (init) => {
      const c = cur, k = c.i++
      if (!(k in c.slots)) c.slots[k] = { v: typeof init === 'function' ? init() : init }
      const s = c.slots[k]
      return [s.v, (nv) => { const next = typeof nv === 'function' ? nv(s.v) : nv; if (!Object.is(next, s.v)) { s.v = next; c.dirty() } }]
    },
    useRef: (init) => { const c = cur, k = c.i++; if (!(k in c.slots)) c.slots[k] = { current: init }; return c.slots[k] },
    useEffect: (fn, deps) => {
      const c = cur, k = c.i++, prev = c.slots[k]
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]))
      if (changed) c.pending.push(() => { if (prev && prev.cleanup) prev.cleanup(); c.slots[k] = { deps, cleanup: fn() } })
    },
    useMemo: (f) => f(),
    useCallback: (f) => f,
  }
  const mount = (Component, props) => {
    const c = { slots: [], i: 0, pending: [], props, tree: null, dead: false, scheduled: false }
    c.render = () => { cur = c; c.i = 0; c.tree = Component(c.props); cur = null; for (const f of c.pending.splice(0)) f() }
    c.dirty = () => { if (c.scheduled || c.dead) return; c.scheduled = true; queueMicrotask(() => { c.scheduled = false; if (!c.dead) c.render() }) }
    c.render()
    const walk = (n, f) => { if (n && typeof n === 'object') { f(n); (n.children || []).forEach((x) => walk(x, f)) } }
    return {
      rerender: (p) => { c.props = { ...c.props, ...p }; c.render() },
      unmount: () => { c.dead = true; for (const s of c.slots) if (s && s.cleanup) s.cleanup() },
      texts: () => { const out = []; walk(c.tree, (n) => { for (const x of n.children || []) if (typeof x === 'string') out.push(x) }); return out.join('|') },
      find: (title) => { let hit; walk(c.tree, (n) => { if (!hit && n.props && n.props.title === title) hit = n }); return hit },
      has: (cls) => { let hit = false; walk(c.tree, (n) => { if (n.props && typeof n.props.className === 'string' && n.props.className.split(' ').includes(cls)) hit = true }); return hit },
    }
  }
  return { react, mount }
}

const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)) }

/** A fake Monaco recording what the component does to it. */
function fakeMonaco({ goToDiff = true, changes = [{ modifiedStartLineNumber: 3 }, { modifiedStartLineNumber: 10 }], defaultEol = '\r\n' } = {}) {
  const log = [], models = [], gos = [], updates = [], commands = {}, reveals = [], eolCalls = []
  const mkEditor = (name) => ({ name, cursor: 1, addCommand: (key, fn) => { commands[name + ':' + key] = fn }, onDidChangeCursorPosition(f) { this.cursorCb = f }, getPosition() { return { lineNumber: this.cursor } }, setPosition(p) { this.cursor = p.lineNumber }, revealLineInCenter: (l) => reveals.push(l) })
  const orig = mkEditor('o'), mod2 = mkEditor('m')
  const diff = { changes, getOriginalEditor: () => orig, getModifiedEditor: () => mod2, setModel(m) { log.push('setModel'); this.model = m }, getLineChanges() { return this.changes }, onDidUpdateDiff(f) { this.updateCb = f }, updateOptions: (o) => updates.push(o), layout() {}, dispose: () => log.push('diff.dispose') }
  if (goToDiff) diff.goToDiff = (d) => gos.push(d)
  const monaco = {
    KeyCode: { F7: 65, KeyS: 49 }, KeyMod: { Shift: 1024, CtrlCmd: 2048 },
    editor: {
      // Like Monaco: the model takes the line ending of its text (the majority one, LF on a tie) and the platform default (CRLF here, as on Windows) when the text has no line break.
      createModel: (text, lang) => {
        const detect = (t) => { const crlf = (t.match(/\r\n/g) || []).length, lf = (t.match(/\n/g) || []).length - crlf; return crlf + lf === 0 ? defaultEol : crlf > lf ? '\r\n' : '\n' }
        let raw = text.replace(/\r\n/g, '\n'), eol = detect(text)
        const m = {
          lang, listeners: [], getValue: () => raw.split('\n').join(eol), getEOL: () => eol,
          setEOL(seq) { eolCalls.push(models.indexOf(m) + ':' + (seq === 1 ? 'crlf' : 'lf')); eol = seq === 1 ? '\r\n' : '\n' },
          setValue(t) { raw = t.replace(/\r\n/g, '\n'); eol = detect(t); this.listeners.forEach((f) => f()) }, // like Monaco, setValue takes the line ending of the new text
          edit(t) { raw = t; this.listeners.forEach((f) => f()) }, // a keystroke: the model keeps its own line ending
          onDidChangeContent(f) { this.listeners.push(f) },
        }
        m.dispose = () => log.push('model.dispose:' + models.indexOf(m)); models.push(m); return m
      },
      EndOfLineSequence: { LF: 0, CRLF: 1 },
      createDiffEditor: (container, opts) => { log.push('createDiffEditor'); diff.opts = opts; return diff },
    },
    languages: {},
  }
  return { monaco, diff, orig, mod: mod2, models, log, gos, updates, commands, reveals, eolCalls }
}

const SIDES_OK = { ok: true, original: { text: 'a\n', missing: false }, modified: { text: 'a\nb\n', missing: false, sha256: 'sha-1' }, editable: true, eol: 'lf' }
const KEY = { f7: 65, shiftF7: 1024 | 65, ctrlS: 2048 | 49 }

/** Mount MonacoDiff on the real bundle code. fetchImpl answers /v1/sides with `sides` and /v1/save with `save(body)`. */
async function mountMonaco({ sides = SIDES_OK, save, monacoOpts, spec = {}, props = {} } = {}) {
  const rt = makeRuntime()
  const { mod: m2, sandbox } = loadClient('MonacoDiff', rt.react)
  const fm = fakeMonaco(monacoOpts)
  sandbox.window.__dshGitViewMonaco = Promise.resolve(fm.monaco)
  const fetches = [], saves = []
  fetchImpl = async (url, init) => {
    fetches.push(url)
    if (String(url).includes('/v1/sides')) { if (sides instanceof Error) throw sides; return { ok: true, status: 200, json: async () => sides } }
    const body = JSON.parse(init.body); saves.push({ url, body })
    const r = save ? await save(body) : { status: 200, ok: true, sha256: 'sha-2', size: 4 }
    return { ok: r.status < 400, status: r.status, json: async () => { const { status, ...rest } = r; return rest } }
  }
  const win = sandbox.window
  const confirms = [], listeners = { add: [], remove: [] }
  win.confirm = (m) => { confirms.push(m); return win.confirmAnswer }
  win.confirmAnswer = false
  win.addEventListener = (n, f) => listeners.add.push([n, f])
  win.removeEventListener = (n, f) => listeners.remove.push([n, f])
  const calls = { back: 0, nav: [], fallback: [] }
  const prefs = { diffMode: 'split', wrap: true, lineNumbers: true, ws: false, full: false }
  const allProps = {
    spec: { mode: 'file', scope: 'unstaged', file: { path: 'src/a.ts', status: 'M' }, ...spec }, params: { session: 's1' }, prefs, setPrefs: () => {},
    onBack: () => { calls.back++ }, onNavigate: (f) => { calls.nav.push(f.path) }, onFallback: (w) => { calls.fallback.push(w) }, ...props,
  }
  const view = rt.mount(m2.__test.MonacoDiff, allProps)
  await settle()
  return { view, fm, fetches, saves, win, confirms, listeners, calls, prefs, props: allProps }
}
const type = (t, text) => { t.fm.models[1].setValue(text) }

test('MonacoDiff creates models and the diff editor with the specified options once the sides load', async () => {
  const t = await mountMonaco()
  assert.deepEqual(t.fetches, ['/git-view/v1/sides?session=s1&scope=unstaged&path=src%2Fa.ts'])
  assert.deepEqual(t.fm.models.map((m) => [m.lang, m.getValue()]), [['typescript', 'a\n'], ['typescript', 'a\nb\n']])
  assert.deepEqual(plain(t.fm.diff.opts), { renderSideBySide: true, wordWrap: 'on', lineNumbers: 'on', ignoreTrimWhitespace: false, hideUnchangedRegions: { enabled: true }, originalEditable: false, readOnly: false, automaticLayout: true, scrollBeyondLastLine: false, theme: 'vs-dark' })
  assert.deepEqual(t.fm.log, ['createDiffEditor', 'setModel'])
  assert.equal(t.fm.diff.model.original, t.fm.models[0])
  assert.equal(t.fm.diff.model.modified, t.fm.models[1])
  assert.equal(t.view.find('Save (Ctrl+S)').props.disabled, true, 'nothing to save yet')
  assert.ok(!t.view.texts().includes('Read-only'))
  assert.equal(t.calls.fallback.length, 0)
})

test('MonacoDiff counter and change buttons follow the diff and the cursor; goToDiff or its fallback moves to the change', async () => {
  const t = await mountMonaco()
  assert.match(t.view.texts(), /…/, 'before Monaco has computed the diff')
  assert.equal(t.view.find('Next change').props.disabled, true)
  t.fm.diff.updateCb(); await settle()
  assert.match(t.view.texts(), /0 of 2/)
  t.fm.mod.cursor = 3; t.fm.mod.cursorCb(); await settle()
  assert.match(t.view.texts(), /1 of 2/)
  assert.equal(t.view.find('Next change').props.disabled, false)
  t.view.find('Next change').props.onClick(); t.view.find('Previous change').props.onClick()
  t.fm.commands['m:' + KEY.f7](); t.fm.commands['o:' + KEY.shiftF7]()
  assert.deepEqual(t.fm.gos, ['next', 'previous', 'next', 'previous'])
  // no changes at all
  const none = await mountMonaco({ monacoOpts: { changes: [] } })
  none.fm.diff.updateCb(); await settle()
  assert.match(none.view.texts(), /No changes/)
  assert.equal(none.view.find('Next change').props.disabled, true)
  // a Monaco without goToDiff: getLineChanges + revealLineInCenter
  const old = await mountMonaco({ monacoOpts: { goToDiff: false } })
  old.fm.diff.updateCb(); await settle()
  old.view.find('Next change').props.onClick()
  old.view.find('Next change').props.onClick()
  old.view.find('Previous change').props.onClick()
  assert.deepEqual(old.fm.reveals, [3, 10, 3])
  assert.equal(old.fm.mod.cursor, 3)
})

test('MonacoDiff: editing marks the file dirty, Save and Ctrl+S post the loaded hash and then clear the dirty state', async () => {
  const t = await mountMonaco()
  type(t, 'a\nb\nc\n'); await settle()
  assert.match(t.view.texts(), /●/)
  assert.equal(t.view.find('Save (Ctrl+S)').props.disabled, false)
  assert.deepEqual(t.listeners.add.map((l) => l[0]), ['beforeunload'])
  t.fm.commands['m:' + KEY.ctrlS](); await settle()
  assert.deepEqual(t.saves, [{ url: '/git-view/v1/save?session=s1', body: { path: 'src/a.ts', content: 'a\nb\nc\n', expectedSha256: 'sha-1', force: false } }])
  assert.match(t.view.texts(), /Saved/)
  assert.ok(!t.view.texts().includes('●'))
  assert.deepEqual(t.listeners.remove.map((l) => l[0]), ['beforeunload'], 'the unload warning is removed once clean')
  assert.equal(t.listeners.remove[0][1], t.listeners.add[0][1])
  // Ctrl+S with nothing changed does not post; the next save uses the hash the server returned
  t.fm.commands['m:' + KEY.ctrlS](); await settle()
  assert.equal(t.saves.length, 1)
  type(t, 'x\n'); await settle()
  assert.ok(!t.view.texts().includes('Saved'), 'the Saved banner goes away on the next edit')
  t.view.find('Save (Ctrl+S)').props.onClick(); await settle()
  assert.equal(t.saves[1].body.expectedSha256, 'sha-2')
})

test('MonacoDiff: a 409 shows Overwrite / Reload / Keep editing; each does what it says', async () => {
  const conflict = { status: 409, ok: false, conflict: true, current: { content: 'on disk\n', sha256: 'sha-disk' } }
  // Keep editing: banner goes, edits and dirty state stay
  let t = await mountMonaco({ save: async () => conflict })
  type(t, 'mine\n'); t.fm.commands['m:' + KEY.ctrlS](); await settle()
  assert.match(t.view.texts(), /This file changed on disk since the diff loaded\./)
  for (const label of ['Overwrite', 'Reload', 'Keep editing']) assert.match(t.view.texts(), new RegExp(label))
  t.view.find('Dismiss and keep my edits').props.onClick(); await settle()
  assert.ok(!t.view.texts().includes('changed on disk'))
  assert.equal(t.fm.models[1].getValue(), 'mine\n')
  assert.match(t.view.texts(), /●/)
  // Reload: the editor takes the disk text and the new hash; clean again
  t = await mountMonaco({ save: async () => conflict })
  type(t, 'mine\n'); t.fm.commands['m:' + KEY.ctrlS](); await settle()
  t.view.find('Discard my edits and load the file from disk').props.onClick(); await settle()
  assert.equal(t.fm.models[1].getValue(), 'on disk\n')
  assert.ok(!t.view.texts().includes('●'))
  assert.ok(!t.view.texts().includes('changed on disk'))
  type(t, 'on disk\nmore\n'); await settle()
  t.view.find('Save (Ctrl+S)').props.onClick(); await settle()
  assert.equal(t.saves.at(-1).body.expectedSha256, 'sha-disk', 'the next save is based on the disk version')
  // Overwrite: posts again with force and the edits
  let n = 0
  t = await mountMonaco({ save: async (b) => (++n === 1 ? conflict : { status: 200, ok: true, sha256: 'sha-3', size: 1 }) })
  type(t, 'mine\n'); t.fm.commands['m:' + KEY.ctrlS](); await settle()
  t.view.find('Replace the file on disk with my edits').props.onClick(); await settle()
  assert.deepEqual(t.saves.map((s) => [s.body.content, s.body.force]), [['mine\n', false], ['mine\n', true]])
  assert.match(t.view.texts(), /Saved/)
})

test('MonacoDiff: other save failures show a red banner with the server text and keep the edits', async () => {
  const t = await mountMonaco({ save: async () => ({ status: 400, ok: false, error: 'file is a symlink: src/a.ts' }) })
  type(t, 'mine\n'); t.fm.commands['m:' + KEY.ctrlS](); await settle()
  assert.ok(t.view.has('bad'))
  assert.match(t.view.texts(), /Save failed/)
  assert.match(t.view.texts(), /file is a symlink: src\/a\.ts/)
  assert.equal(t.fm.models[1].getValue(), 'mine\n')
  assert.match(t.view.texts(), /●/)
  assert.equal(t.view.find('Save (Ctrl+S)').props.disabled, false, 'can retry')
  // a dropped connection is reported the same way
  const t2 = await mountMonaco({ save: async () => { throw new TypeError('Failed to fetch') } })
  type(t2, 'x\n'); t2.fm.commands['m:' + KEY.ctrlS](); await settle()
  assert.match(t2.view.texts(), /Failed to fetch/)
})

test('MonacoDiff: read-only scopes get a read-only editor, the label and no Save button', async () => {
  const t = await mountMonaco({ spec: { scope: 'staged' }, sides: { ...SIDES_OK, editable: false } })
  assert.match(t.view.texts(), /Read-only/)
  assert.equal(t.view.find('Save (Ctrl+S)'), undefined)
  assert.equal(t.fm.diff.opts.readOnly, true)
  // the client does not trust `editable` for a scope that is never editable
  const t2 = await mountMonaco({ spec: { scope: 'commit', sha: 'abc' }, sides: SIDES_OK })
  assert.equal(t2.fm.diff.opts.readOnly, true)
  type(t2, 'x'); t2.fm.commands['m:' + KEY.ctrlS](); await settle()
  assert.equal(t2.saves.length, 0)
})

test('MonacoDiff falls back to the classic diff for binary, too-large, non-UTF-8, failed and busy answers without creating an editor', async () => {
  for (const [reason, re] of [['binary', /Binary file/], ['too-large', /too large/], ['not-utf8', /not UTF-8/], ['error', /could not load/], [undefined, /could not load/]]) {
    const t = await mountMonaco({ sides: { ok: false, reason, error: 'x' } })
    assert.equal(t.calls.fallback.length, 1, String(reason))
    assert.match(t.calls.fallback[0], re)
    assert.equal(t.fm.models.length, 0)
    assert.ok(!t.fm.log.includes('createDiffEditor'))
  }
  const busy = await mountMonaco({ sides: Object.assign(new Error('busy, try again'), { status: 429 }) })
  assert.equal(busy.calls.fallback.length, 1)
  assert.match(busy.calls.fallback[0], /busy, try again/)
  assert.equal(busy.fm.models.length, 0)
})

test('MonacoDiff disposes the editor before both models on unmount, and ignores a sides answer that arrives after it', async () => {
  const t = await mountMonaco()
  t.view.unmount()
  assert.deepEqual(t.fm.log, ['createDiffEditor', 'setModel', 'diff.dispose', 'model.dispose:0', 'model.dispose:1'])
  // stale: unmounted while the sides request is still in flight
  const rt = makeRuntime()
  const { mod: m2, sandbox } = loadClient('MonacoDiff', rt.react)
  const fm = fakeMonaco()
  sandbox.window.__dshGitViewMonaco = Promise.resolve(fm.monaco)
  let release, aborted = false
  fetchImpl = (url, init) => new Promise((resolve) => { init.signal.addEventListener('abort', () => { aborted = true }); release = () => resolve({ ok: true, status: 200, json: async () => SIDES_OK }) })
  const fb = []
  const view = rt.mount(m2.__test.MonacoDiff, { spec: { mode: 'file', scope: 'unstaged', file: { path: 'a.ts' } }, params: { session: 's' }, prefs: { diffMode: 'split' }, setPrefs() {}, onBack() {}, onNavigate() {}, onFallback: (w) => fb.push(w) })
  await settle()
  view.unmount()
  assert.equal(aborted, true, 'the request is aborted')
  release(); await settle()
  assert.equal(fm.models.length, 0)
  assert.deepEqual(fm.log, [])
  assert.deepEqual(fb, [])
})

test('MonacoDiff re-creates the editor for another file and never for a prefs change', async () => {
  const t = await mountMonaco()
  t.view.rerender({ prefs: { ...t.prefs, diffMode: 'inline', wrap: false, lineNumbers: false, ws: true, full: true } }); await settle()
  assert.equal(t.fm.log.filter((l) => l === 'createDiffEditor').length, 1)
  assert.deepEqual(plain(t.fm.updates.at(-1)), { renderSideBySide: false, wordWrap: 'off', lineNumbers: 'off', ignoreTrimWhitespace: true, hideUnchangedRegions: { enabled: false } })
  t.view.rerender({ spec: { mode: 'file', scope: 'unstaged', file: { path: 'src/b.css' } } }); await settle()
  assert.deepEqual(t.fm.log.slice(2, 5), ['diff.dispose', 'model.dispose:0', 'model.dispose:1'], 'the old editor and models go first')
  assert.equal(t.fm.log.filter((l) => l === 'createDiffEditor').length, 2)
  assert.deepEqual(t.fm.models.slice(2).map((m) => m.lang), ['css', 'css'])
})

test('MonacoDiff asks before Back and before switching file while dirty, and not when clean', async () => {
  const sib = [{ path: 'a.ts' }, { path: 'src/a.ts' }, { path: 'z.ts' }]
  const t = await mountMonaco({ spec: { siblings: sib } })
  t.view.find('Back to changes').props.onClick()
  t.view.find('Next file').props.onClick()
  t.view.find('Previous file').props.onClick()
  assert.deepEqual([t.calls.back, t.calls.nav, t.confirms], [1, ['z.ts', 'a.ts'], []], 'clean: no prompt')
  type(t, 'dirty\n'); await settle()
  t.win.confirmAnswer = false
  t.view.find('Back to changes').props.onClick(); t.view.find('Next file').props.onClick(); t.view.find('Previous file').props.onClick()
  assert.deepEqual([t.calls.back, t.calls.nav.length, t.confirms.length], [1, 2, 3], 'refused: nothing happens')
  assert.equal(t.confirms[0], 'Discard your unsaved edits?')
  t.win.confirmAnswer = true
  t.view.find('Back to changes').props.onClick(); t.view.find('Next file').props.onClick()
  assert.deepEqual([t.calls.back, t.calls.nav], [2, ['z.ts', 'a.ts', 'z.ts']])
  assert.equal(t.view.find('Previous file').props.disabled, false)
})

test('MonacoDiff removes its beforeunload warning when it unmounts while dirty', async () => {
  const t = await mountMonaco()
  type(t, 'dirty\n'); await settle()
  assert.equal(t.listeners.add.length, 1)
  t.view.unmount()
  assert.equal(t.listeners.remove.length, 1)
})

// ---- Fix round 1: line endings are kept, and the host can see (and guard) unsaved edits ----

test('MonacoDiff sets both models to the file\'s line ending before it captures the saved text, so a one-line LF file is not saved as CRLF', async () => {
  // the fake (like Monaco on Windows) gives a text without a line break the CRLF default
  const t = await mountMonaco({ sides: { ...SIDES_OK, original: { text: '', missing: true }, modified: { text: 'one line', missing: false, sha256: 'sha-1' }, eol: 'lf' } })
  assert.deepEqual(t.fm.eolCalls, ['0:lf', '1:lf'])
  assert.deepEqual(t.fm.models.map((m) => m.getEOL()), ['\n', '\n'])
  t.fm.models[1].edit('one line\nsecond'); await settle()
  t.fm.commands['m:' + KEY.ctrlS](); await settle()
  assert.equal(t.saves[0].body.content, 'one line\nsecond', 'no \\r\\n appears')
})

test('MonacoDiff applies a CRLF file\'s line ending too, and a fresh load is not dirty', async () => {
  const t = await mountMonaco({ monacoOpts: { defaultEol: '\n' }, sides: { ...SIDES_OK, original: { text: 'a\nb', missing: false }, modified: { text: 'a\nb', missing: false, sha256: 'sha-1' }, eol: 'crlf' } })
  assert.deepEqual(t.fm.eolCalls, ['0:crlf', '1:crlf'])
  assert.equal(t.fm.models[1].getValue(), 'a\r\nb')
  assert.equal(t.view.find('Save (Ctrl+S)').props.disabled, true)
  t.fm.commands['m:' + KEY.ctrlS](); await settle()
  assert.deepEqual(t.saves, [], 'savedText was captured after setEOL, so nothing is dirty and Ctrl+S posts nothing')
  t.fm.models[1].edit('a\nb\nc'); await settle()
  t.fm.commands['m:' + KEY.ctrlS](); await settle()
  assert.equal(t.saves[0].body.content, 'a\r\nb\r\nc')
})

test('MonacoDiff keeps the line ending when a conflict is reloaded from disk', async () => {
  const t = await mountMonaco({ sides: { ...SIDES_OK, modified: { text: 'a\nb', missing: false, sha256: 'sha-1' }, eol: 'lf' }, save: () => ({ status: 409, ok: false, current: { content: 'only one line', sha256: 'sha-9' } }) })
  t.fm.models[1].edit('a\nb\nc'); await settle()
  t.fm.commands['m:' + KEY.ctrlS](); await settle()
  t.view.find('Discard my edits and load the file from disk').props.onClick(); await settle()
  assert.equal(t.fm.models[1].getEOL(), '\n')
  assert.equal(t.view.find('Save (Ctrl+S)').props.disabled, true, 'reloaded text is the saved text')
})

test('MonacoDiff reports dirtiness to the host through onDirtyChange: true after an edit, false after a save and on unmount', async () => {
  const seen = []
  const t = await mountMonaco({ props: { onDirtyChange: (d) => seen.push(d) } })
  assert.ok(!seen.includes(true), 'a fresh load is not dirty')
  t.fm.models[1].edit('a\nb\nc\n'); await settle()
  assert.equal(seen.at(-1), true)
  t.fm.commands['m:' + KEY.ctrlS](); await settle()
  assert.equal(seen.at(-1), false, 'saved')
  t.fm.models[1].edit('again\n'); await settle()
  assert.equal(seen.at(-1), true)
  t.view.unmount()
  assert.equal(seen.at(-1), false, 'unmount clears it so the host never keeps a stale true')
})

test('MonacoDiff reports false when the file changes while dirty', async () => {
  const seen = []
  const t = await mountMonaco({ props: { onDirtyChange: (d) => seen.push(d) } })
  t.fm.models[1].edit('x\n'); await settle()
  assert.equal(seen.at(-1), true)
  t.view.rerender({ spec: { mode: 'file', scope: 'unstaged', file: { path: 'src/b.css' } } }); await settle()
  assert.equal(seen.at(-1), false)
})

test('MonacoDiff works without an onDirtyChange prop', async () => {
  const t = await mountMonaco()
  t.fm.models[1].edit('x\n'); await settle()
  assert.match(t.view.texts(), /●/)
  t.view.unmount()
})

test('DiffPanel passes onDirtyChange down to the diff view (source check)', () => {
  assert.match(source, /function DiffPanel\(\{[^}]*onDirtyChange[^}]*\}\)/)
  assert.match(source, /h\(DiffView, \{[^\n]*onNavigate: \(\) => \{\}, onDirtyChange \}/)
  assert.match(source, /function DiffView\(\{[^}]*onDirtyChange[^}]*\}\)/)
})
