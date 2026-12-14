import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Hex SHA-256 of a string; used to tell whether MEMORY.md is still the one the store wrote. */
export const sha256 = (text) => createHash('sha256').update(String(text ?? '')).digest('hex')

/** A memory topic file: kebab-case, `.md`, no separators, not a Windows reserved device name (con, nul, com1...). MEMORY.md (the index) is deliberately not one: only the store writes it. */
export const SAFE_FILE = /^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\.md$)[a-z0-9]+(?:-[a-z0-9]+)*\.md$/
const SAFE_OUT = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:md|json|bak)$/
const SAFE_RUN = /^dream-[0-9-]+$/

export const defaultStateDir = () => join(homedir(), '.dsh', 'dreaming')

const atomicWrite = (path, text) => {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}

/**
 * The dream store: `<dir>/MEMORY.md` (index), `<dir>/<topic>.md` files, `<dir>/state.json`, `<dir>/reports/` and `<dir>/runs/`.
 * The topic and index writers are used only by apply.js, after the user approved a proposal; each write is preceded by a backup under `<dir>/backups/<runId>/`.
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
    readTopic(file) {
      if (!SAFE_FILE.test(file)) throw new Error(`unsafe file name: ${file}`)
      try { return readFileSync(join(dir, file), 'utf8') } catch { return undefined }
    },
    writeTopic(file, content) {
      if (!SAFE_FILE.test(file)) throw new Error(`unsafe file name: ${file}`)
      mkdirSync(dir, { recursive: true })
      atomicWrite(join(dir, file), content)
    },
    deleteTopic(file) {
      if (!SAFE_FILE.test(file)) throw new Error(`unsafe file name: ${file}`)
      rmSync(join(dir, file), { force: true })
    },
    writeIndex(text) {
      mkdirSync(dir, { recursive: true })
      atomicWrite(join(dir, 'MEMORY.md'), text)
    },
    /** Copies `content` of a topic file (or of MEMORY.md) to `<dir>/backups/<runId>/<file>.bak`. */
    backup(runId, file, content) {
      if (!SAFE_RUN.test(runId)) throw new Error(`unsafe run id: ${runId}`)
      if (!SAFE_FILE.test(file) && file !== 'MEMORY.md') throw new Error(`unsafe file name: ${file}`)
      return writeInto(join(dir, 'backups', runId), `${file}.bak`, content)
    },
    readProvenance() {
      try {
        const p = JSON.parse(readText(join(dir, 'provenance.json')))
        return p && typeof p === 'object' && !Array.isArray(p) ? p : {}
      } catch { return {} }
    },
    writeProvenance(map) {
      mkdirSync(dir, { recursive: true })
      atomicWrite(join(dir, 'provenance.json'), JSON.stringify(map, null, 2))
    },
    writeReport: (name, markdown) => writeInto(reports, name, markdown),
    writeRun: (name, summary) => writeInto(runs, name, JSON.stringify(summary, null, 2)),
  }
  return store
}
