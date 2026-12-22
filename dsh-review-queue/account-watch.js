/**
 * The switch trigger of the limit auto-resume: sessions stopped by the Claude usage limit or by a sign-in / token error (paused kind 'limit') are prompted to continue
 * as soon as the Claude account that DSH runs is changed or logged in again, by ANY route (the DSH Settings account flow, a changed activeAccount, `claude auth login`
 * in a terminal, the Review Queue's own limit card). The card's own sign-in is only one such route (index.js onSignedIn, limit-signin.js).
 *
 * The effective account is the one DSH's calls really use: the activeAccount when that account has a saved login folder, otherwise the default ~/.claude login
 * (its email is read by DSH from ~/.claude.json oauthAccount). A look every few seconds compares it with the account remembered on disk (a switch made while the app was closed
 * is seen at the first look after the start). Within a run a new email counts only when two looks in a row show it (one odd status read, an account that briefly looks signed out,
 * is no switch); the change is dated at the first of the two looks. What frees a stop (lastWrite = when it stopped):
 *   - a usage-limit stop: an account change observed after it (the old account is still limited; a token refresh or a re-login of the same account changes nothing),
 *   - an auth stop: an account change after it, or the effective login's credentials file written after it (a login renewed by anyone; the stop is exactly that login failing).
 * The two triggers are tracked apart (the account change by its time, the credentials by their file time being a different one than the handled one, so a file time in the
 * future or one that moved back cannot block the other trigger for good). A trigger stays open until it is handled: a fresh paused scan, then limitResume of the freed stops only.
 * A failed rescan, a failed resume or prompts that failed leave it open, and a later look tries again (MAX_ATTEMPTS looks, then the pinned card's Resume all (N) is left to the user);
 * a session is recorded as resumed only when it was prompted. A stop is prompted automatically at most once (not again while resumed[session] >= its lastWrite, and not for COOLDOWN_MS),
 * and a stop that happens after the trigger is never freed by it, so a session that fails again on the new account is not prompted again (no loop).
 * A look that does not settle within timeoutMs is cut off (logged); a late answer of it prompts nothing.
 * Nothing secret is read: only the emails the DSH service reports and file times; the state file holds the account email, times and the ids of the prompted sessions; no log line carries an email.
 */
import { stat } from 'node:fs/promises'
import { join } from 'node:path'

/** A session this watch prompted is not prompted again by it for this long, whatever happens to the account. */
export const COOLDOWN_MS = 10 * 60_000
/** A trigger is tried this many looks (a failed rescan or resume is retried) before it is dropped. */
export const MAX_ATTEMPTS = 3
/** One look (status, rescan, prompts) must be over within this time, else it is cut off. */
export const CHECK_TIMEOUT_MS = 2 * 60_000
const RESUMED_KEEP_MS = 7 * 24 * 3600_000
const SAFE_ID = /^[a-z0-9][a-z0-9._-]*$/u
const CREDENTIALS_FILE = '.credentials.json'
const normalize = (email) => String(email).trim().toLowerCase()
const finite = (n) => (Number.isFinite(n) ? n : 0)
const oneLine = (text) => String(text ?? 'unknown').replaceAll(/\s+/gu, ' ').slice(0, 120)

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
 *   [{ id, sessionId, lastWrite, cause: 'limit' | 'auth' }], rescan() -> { ok }, resume(itemIds) -> { ok, resumed, failed } (a prompted item is closed, so one that is
 *   still in stopsOf() afterwards was not prompted), busy() (a card sign-in run is live), enabled(), io ({ read, write }: the state text), now, log, cooldownMs, timeoutMs.
 * @returns {{ check: () => Promise<{ action: string }> }} action: off | overlap | busy | unknown | none | rescan-failed | resumed | timeout | error
 */
export function createAccountWatch({ statusOf, credentialsMtime, stopsOf, rescan, resume, busy, enabled, io, now = Date.now, log = () => {}, cooldownMs = COOLDOWN_MS, timeoutMs = CHECK_TIMEOUT_MS }) {
  let running = false
  let mem
  let pending // { email, at }: a new email seen on one look, not yet on a second
  let attempts = { key: '', n: 0 }
  let unreadable = false // logged once until a login can be read again

  function load() {
    try {
      const data = JSON.parse(io?.read() ?? 'null')
      if (data?.v === 1 && typeof data.email === 'string' && data.email) {
        const resumed = {}
        if (data.resumed && typeof data.resumed === 'object') for (const [id, at] of Object.entries(data.resumed)) if (Number.isFinite(at)) resumed[id] = at
        const changedAt = finite(data.changedAt)
        // An older file has one handledAt for both triggers: the account change counts as handled when it is not newer than it; the credentials are judged at the first look (legacyHandledAt).
        const legacy = !Number.isFinite(data.handledChangeAt)
        return {
          email: data.email, changedAt, resumed,
          handledChangeAt: legacy ? Math.min(changedAt, finite(data.handledAt)) : data.handledChangeAt,
          credentialsHandled: Number.isFinite(data.credentialsHandled) ? data.credentialsHandled : undefined,
          ...(legacy ? { legacyHandledAt: finite(data.handledAt) } : {}),
        }
      }
    } catch { /* a baseline below */ }
    return undefined
  }
  function save(state) {
    const resumed = Object.fromEntries(Object.entries(state.resumed).filter(([, at]) => now() - at < RESUMED_KEEP_MS))
    mem = { ...state, resumed }
    const { email, changedAt, handledChangeAt, credentialsHandled } = mem
    try { io?.write(JSON.stringify({ v: 1, email, changedAt, handledChangeAt, credentialsHandled: finite(credentialsHandled), resumed })) } catch (error) { log('account watch: state not saved: ' + String(error?.message ?? error)) }
  }

  async function look(live) {
    let account
    try { account = effectiveAccount(await statusOf()) } catch { account = undefined }
    if (live.dead) return { action: 'timeout' }
    if (!account) {
      if (!unreadable) log('account watch: no Claude login can be read; a switch is not detected until one can')
      unreadable = true
      return { action: 'unknown' }
    }
    unreadable = false
    const first = mem === undefined // the first look of this run: an email that differs from the one on disk was changed while the app was closed
    let state = mem ?? load()
    if (!state) {
      state = { email: account.email, changedAt: 0, handledChangeAt: 0, credentialsHandled: 0, resumed: {} } // nothing known about the past: the stops before now are not tied to a switch
      save(state)
    } else if (state.email !== account.email) {
      if (first || pending?.email === account.email) {
        state = { ...state, email: account.email, changedAt: pending?.email === account.email ? pending.at : now() }
        pending = undefined
        save(state)
        log('account watch: the Claude account in use changed')
      } else pending = { email: account.email, at: now() }
    } else pending = undefined
    mem = state
    if (pending) return { action: 'none' } // not confirmed yet: its login file must not free anything either
    let credentialsAt = 0
    try { credentialsAt = finite(Number(await credentialsMtime(account))) } catch { /* no time known: only an account change counts */ }
    if (live.dead) return { action: 'timeout' }
    if (state.credentialsHandled === undefined) {
      mem = state = { ...state, credentialsHandled: state.legacyHandledAt !== undefined && credentialsAt <= state.legacyHandledAt ? credentialsAt : 0 }
    }
    const changeOpen = state.changedAt !== state.handledChangeAt
    const credentialsOpen = credentialsAt > 0 && credentialsAt !== state.credentialsHandled
    if (!changeOpen && !credentialsOpen) return { action: 'none' }

    // A trigger nobody has handled: look at the sessions as they are now, not as the last scan saw them.
    const key = `${state.changedAt}|${credentialsOpen ? credentialsAt : 0}`
    if (attempts.key !== key) attempts = { key, n: 0 }
    attempts.n++
    const lastTry = attempts.n >= MAX_ATTEMPTS
    const handled = (resumed = state.resumed) => save({ ...state, handledChangeAt: state.changedAt, ...(credentialsOpen ? { credentialsHandled: credentialsAt } : {}), resumed })
    let scan
    try { scan = await rescan() } catch (error) { scan = { ok: false, error: String(error?.message ?? error) } }
    if (live.dead) return { action: 'timeout' }
    if (!enabled()) return { action: 'off' }
    if (!scan?.ok) {
      log(`account watch: rescan failed (${oneLine(scan?.error)}); ${lastTry ? 'use Resume all (N)' : 'will try again'}`)
      if (lastTry) handled()
      return { action: 'rescan-failed' }
    }
    if (busy()) return { action: 'busy' } // a card sign-in run started meanwhile: it changes the login and has its own resume; this trigger stays open
    const t = now()
    const freedBy = (s) => (changeOpen && state.changedAt > s.lastWrite) || (s.cause === 'auth' && credentialsOpen && Math.min(credentialsAt, t) > s.lastWrite)
    const prompted = (s) => state.resumed[s.sessionId] !== undefined && (state.resumed[s.sessionId] >= s.lastWrite || t - state.resumed[s.sessionId] < cooldownMs)
    const eligible = stopsOf().filter((s) => freedBy(s) && !prompted(s))
    if (!eligible.length) { handled(); return { action: 'none' } }
    const resumed = { ...state.resumed }
    for (const s of eligible) resumed[s.sessionId] = t
    save({ ...state, resumed }) // before the prompts: at most one automatic resume per stop, even when the app dies in between
    let result
    try { result = await resume(eligible.map((s) => s.id)) } catch (error) { result = { ok: false, error: String(error?.message ?? error) } }
    if (live.dead) return { action: 'timeout' }
    // A prompted stop is closed; one still open afterwards was not prompted: it is not recorded as resumed, and the trigger stays open for it.
    let left = []
    if (!(result?.ok && !result.failed)) {
      try { const open = new Set(stopsOf().map((s) => s.id)); left = eligible.filter((s) => open.has(s.id)) } catch { /* unknown: they stay recorded, no second prompt */ }
    }
    for (const s of left) { if (state.resumed[s.sessionId] === undefined) delete resumed[s.sessionId]; else resumed[s.sessionId] = state.resumed[s.sessionId] }
    if (!left.length || lastTry) handled(resumed)
    else save({ ...state, resumed })
    log(`account watch: ${eligible.length} stopped session(s) after the account change: ${result?.ok ? `${result.resumed} resumed, ${result.failed} failed` : `not resumed (${oneLine(result?.error)})`}${left.length ? (lastTry ? '; use Resume all (N)' : '; will try again') : ''}`)
    return { action: 'resumed', eligible: eligible.length, result }
  }

  return {
    async check() {
      if (!enabled()) return { action: 'off' }
      if (running) return { action: 'overlap' }
      if (busy()) return { action: 'busy' }
      running = true
      const live = { dead: false }
      let timer
      const limit = new Promise((resolve) => {
        timer = setTimeout(() => { live.dead = true; log(`account watch: check timed out (no answer within ${Math.ceil(timeoutMs / 1000)} s)`); resolve({ action: 'timeout' }) }, timeoutMs)
        timer.unref?.()
      })
      const run = look(live).catch((error) => {
        if (!live.dead) log('account watch: check failed: ' + String(error?.message ?? error).slice(0, 200))
        return { action: 'error' }
      })
      try { return await Promise.race([run, limit]) } finally { clearTimeout(timer); running = false }
    },
  }
}
