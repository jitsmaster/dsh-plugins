import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** A memory topic file: kebab-case, `.md`, no separators. MEMORY.md (the index) is deliberately not one: only the store writes it. */
export const SAFE_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/
const SAFE_OUT = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:md|json)$/

export const defaultStateDir = () => join(homedir(), '.dsh', 'dreaming')

const atomicWrite = (path, text) => {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}

/**
 * The dream store: `<dir>/MEMORY.md` (index), `<dir>/<topic>.md` files, `<dir>/state.json`, `<dir>/reports/` and `<dir>/runs/`.
 * Phase 1 only reads the memory and writes state, reports and run summaries; it never touches MEMORY.md or a topic file.
 */
export function createStore(dir = defaultStateDir()) {
  const reports = join(dir, 'reports')
  const runs = join(dir, 'runs')
  const readText = (path) => { try { return readFileSync(path, 'utf8') } catch { return '' } }
  const writeInto = (folder, name, text) => {
    if (!SAFE_OUT.test(name)) throw new Error(`unsafe file name: ${name}`)
    mkdirSync(folder, { recursive: true })
    const path = join(folder, name)
    atomicWrite(path, text)
    return path
  }
  const store = {
    dir, reports, runs,
    readIndex: () => readText(join(dir, 'MEMORY.md')),
    /** @returns {{ file: string, content: string }[]} */
    listFiles() {
      let names
      try { names = readdirSync(dir) } catch { return [] }
      return names.filter((n) => SAFE_FILE.test(n)).sort().map((file) => ({ file, content: readText(join(dir, file)) }))
    },
    readState() {
      try {
        const s = JSON.parse(readText(join(dir, 'state.json')))
        return s && typeof s === 'object' && !Array.isArray(s) ? s : {}
      } catch { return {} }
    },
    writeState(patch) {
      mkdirSync(dir, { recursive: true })
      const next = { ...store.readState(), ...patch }
      atomicWrite(join(dir, 'state.json'), JSON.stringify(next, null, 2))
      return next
    },
    writeReport: (name, markdown) => writeInto(reports, name, markdown),
    writeRun: (name, summary) => writeInto(runs, name, JSON.stringify(summary, null, 2)),
  }
  return store
}
