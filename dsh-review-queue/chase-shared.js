import { execFile } from 'node:child_process'

/** What the PR chase and PR follow runners share: the shapes a repo name, a branch name and a PR id must have, the workspace lookup, the default sleep and the default script runner. */
export const REPO = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/
export const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/
export const isPrId = (v) => Number.isInteger(v) && v > 0 && v < 1_000_000_000
export const defaultSleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.() })

const MINIMAL_ENV_NAMES = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'PSMODULEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'COMSPEC', 'PATHEXT', 'AZURE_DEVOPS_EXT_PAT', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS'])
/** The few variables a PowerShell child needs (names matched in any case; empty ones dropped): PR Follow starts its scripts with these instead of the whole environment. */
export function minimalEnv(env) {
  const out = {}
  for (const [k, v] of Object.entries(env ?? {})) if (MINIMAL_ENV_NAMES.has(k.toUpperCase()) && typeof v === 'string' && v !== '') out[k] = v
  return out
}

/** Runs a PowerShell script with no shell; the child is killed at the timeout. Resolves { code, stdout } and never rejects. */
export function defaultRun(script, args, { env = process.env, timeoutMs = 90_000, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile('pwsh', ['-NoProfile', '-File', script, ...args], { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '').slice(0, 200), timedOut: !!error?.killed })
    })
    child.stdin?.on('error', () => {}) // a child that dies first must not crash the host with EPIPE/EOF
    if (input !== undefined) child.stdin?.end(input, 'utf8'); else child.stdin?.end()
  })
}

/** The workspace a repo belongs to: the one whose title or folder is the repo name (whole word, any case); undefined when none, several, or the list cannot be read. */
export function workspaceFor(workspacesOf, repo) {
  let list = []
  try { list = workspacesOf() ?? [] } catch { return undefined }
  const want = String(repo).toLowerCase()
  const hits = list.filter((w) => [w?.title, String(w?.path ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop()].some((n) => String(n ?? '').toLowerCase() === want))
  return hits.length === 1 ? hits[0] : undefined
}
