/**
 * The switch trigger of the limit auto-resume: sessions stopped by the Claude usage limit or by a sign-in / token error (paused kind 'limit') are prompted to continue
 * as soon as the Claude account that DSH runs is changed or logged in again, by ANY route (the DSH Settings account flow, a changed activeAccount, `claude auth login`
 * in a terminal, the Review Queue's own limit card). The card's own sign-in is only one such route (index.js onSignedIn, limit-signin.js).
 *
 * The effective account is the one DSH's calls really use: the activeAccount when that account has a saved login folder, otherwise the default ~/.claude login
 * (its email is read by DSH from ~/.claude.json oauthAccount). A look every few seconds compares it with the account remembered on disk (a switch made while the app was closed
 * is seen at the next start). What frees a stop (lastWrite = when it stopped):
 *   - a usage-limit stop: an account change observed after it (the old account is still limited; a token refresh or a re-login of the same account changes nothing),
 *   - an auth stop: an account change after it, or the effective login's credentials file written after it (a login renewed by anyone; the stop is exactly that login failing).
 * Each trigger (an observed change, a newer credentials time) is handled once: a fresh paused scan, then limitResume of the freed stops only. A stop that happens after the
 * trigger is never freed by it, so a session that fails again on the new account is not prompted again (no loop); a session prompted by us is also left alone for COOLDOWN_MS.
 * Nothing secret is read: only the emails the DSH service reports and file times; the state file holds the account email and times.
 */
import { stat } from 'node:fs/promises'
import { join } from 'node:path'

/** A session this watch prompted is not prompted again by it for this long, whatever happens to the account. */
export const COOLDOWN_MS = 10 * 60_000
const RESUMED_KEEP_MS = 7 * 24 * 3600_000
const SAFE_ID = /^[a-z0-9][a-z0-9._-]*$/u
const CREDENTIALS_FILE = '.credentials.json'
const normalize = (email) => String(email).trim().toLowerCase()
const finite = (n) => (Number.isFinite(n) ? n : 0)

/**
 * The account DSH's calls run as, from llm-claude-code's claudeAccounts.status().
 * @returns {{ email: string, source: 'account' | 'default', id?: string } | undefined} undefined when no login can be read
 */
export function effectiveAccount(status) {
  const active = typeof status?.activeAccount === 'string' ? normalize(status.activeAccount) : ''
  if (active && Array.isArray(status.accounts)) {
    const found = status.accounts.find((a) => typeof a?.email === 'string' && normalize(a.email) === active && a.signedIn === true)
    if (found) return { email: active, source: 'account', ...(typeof found.id === 'string' ? { id: found.id } : {}) }
  }
  const fallback = status?.defaultAccount?.email
  return typeof fallback === 'string' && fallback.trim() ? { email: normalize(fallback), source: 'default' } : undefined
}

/**
 * The last-write time of the effective account's credentials file (the file is never read), or undefined when there is none (a keychain login).
 * @param {{ accountsDir: string, defaultCredentials: string, stat?: Function }} o
 */
export function credentialsMtimeReader({ accountsDir, defaultCredentials, stat: statFile = stat }) {
  return async (account) => {
    let file = defaultCredentials
    if (account?.source === 'account') {
      if (typeof account.id !== 'string' || !SAFE_ID.test(account.id)) return undefined
      file = join(accountsDir, account.id, CREDENTIALS_FILE)
    }
    try { return Math.round((await statFile(file)).mtimeMs) } catch { return undefined }
  }
}

/**
 * @param {object} o seams: statusOf() -> claudeAccounts status, credentialsMtime(account) -> ms | undefined, stopsOf() -> open limit-kind items
 *   [{ id, sessionId, lastWrite, cause: 'limit' | 'auth' }], rescan() -> { ok }, resume(itemIds) -> { ok, resumed, failed }, busy() (a card sign-in run is live),
 *   enabled(), io ({ read, write }: the state text), now, log, cooldownMs.
 * @returns {{ check: () => Promise<{ action: string }> }} action: off | overlap | busy | unknown | none | rescan-failed | resumed | error
 */
export function createAccountWatch({ statusOf, credentialsMtime, stopsOf, rescan, resume, busy, enabled, io, now = Date.now, log = () => {}, cooldownMs = COOLDOWN_MS }) {
  let running = false
  let mem

  function load() {
    try {
      const data = JSON.parse(io?.read() ?? 'null')
      if (data?.v === 1 && typeof data.email === 'string' && data.email) {
        const resumed = {}
        if (data.resumed && typeof data.resumed === 'object') for (const [id, at] of Object.entries(data.resumed)) if (Number.isFinite(at)) resumed[id] = at
        return { email: data.email, changedAt: finite(data.changedAt), handledAt: finite(data.handledAt), resumed }
      }
    } catch { /* a baseline below */ }
    return undefined
  }
  function save(state) {
    const resumed = Object.fromEntries(Object.entries(state.resumed).filter(([, at]) => now() - at < RESUMED_KEEP_MS))
    mem = { ...state, resumed }
    try { io?.write(JSON.stringify({ v: 1, email: mem.email, changedAt: mem.changedAt, handledAt: mem.handledAt, resumed })) } catch (error) { log('account watch: state not saved: ' + String(error?.message ?? error)) }
  }

  async function look() {
    let account
    try { account = effectiveAccount(await statusOf()) } catch { account = undefined }
    if (!account) return { action: 'unknown' }
    let state = mem ?? load()
    if (!state) {
      state = { email: account.email, changedAt: 0, handledAt: 0, resumed: {} } // nothing known about the past: the stops before now are not tied to a switch
      save(state)
    } else if (state.email !== account.email) {
      state = { ...state, email: account.email, changedAt: now() }
      save(state)
      log(`account watch: the Claude account in use changed (now ${account.email})`)
    }
    mem = state
    let credentialsAt = 0
    try { credentialsAt = finite(Number(await credentialsMtime(account))) } catch { /* no time known: only an account change counts */ }
    const authAt = Math.max(state.changedAt, credentialsAt)
    if (authAt <= state.handledAt) return { action: 'none' }

    // A trigger nobody has handled: look at the sessions as they are now, not as the last scan saw them.
    let scan
    try { scan = await rescan() } catch (error) { scan = { ok: false, error: String(error?.message ?? error) } }
    if (!enabled()) return { action: 'off' }
    if (!scan?.ok) {
      log(`account watch: rescan failed (${String(scan?.error ?? 'unknown').replaceAll(/\s+/gu, ' ').slice(0, 120)}); use Resume all (N)`)
      save({ ...state, handledAt: authAt })
      return { action: 'rescan-failed' }
    }
    if (busy()) return { action: 'busy' } // a card sign-in run started meanwhile: it changes the login and has its own resume; this trigger stays open
    const t = now()
    const eligible = stopsOf().filter((s) => (s.cause === 'auth' ? authAt : state.changedAt) > s.lastWrite && !(t - (state.resumed[s.sessionId] ?? -Infinity) < cooldownMs))
    const resumed = { ...state.resumed }
    for (const s of eligible) resumed[s.sessionId] = t
    save({ ...state, handledAt: authAt, resumed }) // before the prompts: at most one automatic resume per stop, even when a prompt fails
    if (!eligible.length) return { action: 'none' }
    let result
    try { result = await resume(eligible.map((s) => s.id)) } catch (error) { result = { ok: false, error: String(error?.message ?? error) } }
    log(`account watch: ${eligible.length} stopped session(s) after the account change: ${result?.ok ? `${result.resumed} resumed, ${result.failed} failed` : `not resumed (${String(result?.error ?? 'unknown').replaceAll(/\s+/gu, ' ').slice(0, 120)})`}`)
    return { action: 'resumed', eligible: eligible.length, result }
  }

  return {
    async check() {
      if (!enabled()) return { action: 'off' }
      if (running) return { action: 'overlap' }
      if (busy()) return { action: 'busy' }
      running = true
      try { return await look() } catch (error) {
        log('account watch: check failed: ' + String(error?.message ?? error).slice(0, 200))
        return { action: 'error' }
      } finally { running = false }
    },
  }
}
