/**
 * Paused sessions: top-level DSH sessions that a restart or crash cut off in the middle of work, found in the persisted
 * session logs (~/.dsh/sessions/--<cwd>--/<id>/session.v4.jsonl.zstd; see the vault note "How To Tell A DSH Session Was
 * Cut Off"). The agent (this plugin) scans at startup and on demand; every cut-off session becomes an open item of type
 * 'paused' that the desktop card can resume or dismiss. A session is cut off when
 *   - its last turn has no turn/end (open-turn), or the last turn/end is 'interrupted' with no later turn (interrupted),
 *   - a message queued for the next turn was never consumed (pending-inbox), or its last log frame is half written (torn).
 * Subagents (origin 'subagent') are never listed. A session that is live now is listed for one thing only: its last turn ended on the Claude
 * usage limit or on a sign-in / token error (kind 'limit', closed turn, not working now); an open turn counts only
 * when the log was last written before this app started (a restart) or at least STALE_MS ago, and never for a session
 * this app has seen or has loaded. Reading is cheap: a log is read only when its last-write time is inside the window,
 * the session is not archived or working and the quiet rule holds, and an unchanged log is read once (cache); the work yields to the event loop between logs.
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import * as zlib from 'node:zlib'

/** The prompt that resumes a cut-off session (the only place the text lives). */
export const RESUME_PROMPT = 'Resume the work this session was doing when it was cut off. First check git status and '
  + 'git log in its worktree and the last tool calls, because the last tool may have half-applied, then continue.'
/** An open turn written to less than this long ago is live work, not a cut. */
export const STALE_MS = 2 * 60 * 1000
/** Sessions last written longer ago than this are ignored. */
export const MAX_AGE_MS = 3 * 24 * 3600 * 1000
/** Resume all keeps this many sessions working at a time. */
export const RESUME_CONCURRENCY = 3
export const MAX_LOG_BYTES = 64 * 1024 * 1024
/** A log of a session this app has loaded is decoded in one go (about 100 ms per MB), so a loaded session is read only up to this size. */
export const MAX_LIVE_LOG_BYTES = 8 * 1024 * 1024
const DISMISS_RETENTION_MS = 7 * 24 * 3600 * 1000
export const SESSION_LOG = 'session.v4.jsonl.zstd'
/** The first bytes of every zstd frame. */
export const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const CLIP = 160

const clip = (s, n = CLIP) => (s.length > n ? s.slice(0, n) + '…' : s)
const textOf = (content) => (Array.isArray(content) ? content : [])
  .filter((c) => c?.type === 'text').map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim()

// ---- reading a log -------------------------------------------------------------------------------------------------

/**
 * The records of a log: concatenated zstd frames, one JSON event per line. A decompressor stops after the first frame, so the
 * frames are cut at the zstd magic number; a cut inside a frame (the magic bytes by chance) is repaired by joining the pieces.
 * A frame that cannot be read to the end of the file (a write that was cut short) ends the reading: torn.
 * @returns {{ records: object[], torn: boolean }}
 */
export function parseLog(bytes, opts) {
  const { records, torn } = parseLogFrames(bytes, opts)
  return { records, torn }
}

/**
 * parseLog that also says where the complete frames end: end is the byte offset after the last frame that decoded and whose lines all parsed,
 * complete the number of records up to it. A reader that appends to a log can continue from end later (thread.js); a frame cut short, or one with
 * a broken line, is not counted in either (its records before the break are still in records).
 * @returns {{ records: object[], torn: boolean, end: number, complete: number }}
 */
export function parseLogFrames(bytes, { unzip = zlib.zstdDecompressSync } = {}) {
  if (typeof unzip !== 'function') throw new Error('no zstd codec in this runtime')
  const starts = []
  for (let i = bytes.indexOf(ZSTD_MAGIC); i >= 0; i = bytes.indexOf(ZSTD_MAGIC, i + 4)) starts.push(i)
  if (!starts.length) return { records: [], torn: bytes.length > 0, end: 0, complete: 0 }
  const records = []
  let end = 0
  let complete = 0
  for (let k = 0; k < starts.length; k++) {
    let text
    let frameEnd = 0
    for (let j = k + 1; j <= starts.length && text === undefined; j++) {
      frameEnd = j < starts.length ? starts[j] : bytes.length
      try {
        text = unzip(bytes.subarray(starts[k], frameEnd)).toString('utf8')
        k = j - 1
      } catch { /* a frame cut at a false magic: join the next piece */ }
    }
    if (text === undefined) return { records, torn: true, end, complete }
    for (const line of text.split('\n')) {
      if (!line) continue
      try { records.push(JSON.parse(line)) } catch { return { records, torn: true, end, complete } }
    }
    end = frameEnd
    complete = records.length
  }
  return { records, torn: false, end, complete }
}

// ---- classifying a log ---------------------------------------------------------------------------------------------

const LIMIT_MESSAGE = /session limit|usage limit reached|weekly limit|5-hour limit|opus limit/i
/**
 * The sign-in / token failures of Claude Code, by Claude Code's own phrases only: "Failed to authenticate. API Error: 401", "Failed to authenticate: OAuth session expired
 * and could not be refreshed", "OAuth token has expired / revoked", "Please run /login" (also behind "Not logged in" and "Invalid API key"), "Invalid API key", "API Error: 401".
 * Also counted, because another account cures them: "Credit balance is too low" and the organization refusals (OAuth not allowed, access or API key authentication disabled, a 403 naming the organization).
 * A bare /login path, "session expired", "not logged in", "authentication" or a "401 Unauthorized" can come from a tool, an MCP server or stderr text and is not enough.
 * The adapter (llm-claude-code adapter.ts classify()) gives some of these code AUTH and others PROVIDER_ERROR, so the text decides, but only for these two codes
 * (AUTH_CODES): a timeout, a 429 rate limit, an overload or an abort is something else. Only a message of Claude Code itself counts: another provider's rejected key is
 * not fixed by switching the Claude account.
 */
const AUTH_MESSAGE = /failed to authenticate|oauth (?:session|token) (?:has |is )?(?:expired|been revoked|revoked|invalid)|please run \/login|invalid api key|api error:? 401\b|credit balance is too low|oauth authentication is currently not allowed for this organization|organization has (?:been disabled|disabled (?:claude subscription access|api key authentication))|api error:? 403\b[^\n]{0,200}\borganization\b/i
const AUTH_CODES = ['AUTH', 'PROVIDER_ERROR']

/**
 * Is a turn/end reason a stop by the Claude subscription limit (not a transient 429 rate limit), or by a Claude sign-in / token error (cause 'auth')? The code is
 * PROVIDER_ERROR for the session limit ("... You've hit your session limit · resets 1pm (America/Los_Angeles)"), QUOTA for the older wording; the message decides.
 * Both kinds are one kind for the cards ('limit'): either is cured by switching the Claude account, and an auth stop also by signing in again.
 * @returns {{ resetText?: string, cause?: 'auth' } | null}
 */
function limitStop(reason) {
  if (reason?.kind !== 'error') return null
  const message = String(reason.error?.message ?? '')
  if (reason.error?.code !== 'QUOTA' && !LIMIT_MESSAGE.test(message)) {
    return AUTH_CODES.includes(reason.error?.code) && /^Claude Code\b/.test(message) && AUTH_MESSAGE.test(message) ? { cause: 'auth' } : null
  }
  const epoch = /usage limit reached\s*\|\s*(\d{9,13})/i.exec(message)
  if (epoch) {
    const ms = Number(epoch[1]) * (epoch[1].length > 11 ? 1 : 1000)
    return { resetText: Number.isFinite(new Date(ms).getTime()) ? new Date(ms).toISOString() : undefined }
  }
  // Short and plain only (the text goes onto a card, the hub and the phone): a time, plus a zone like "(America/Los_Angeles)"; anything else in the parentheses is dropped.
  const reset = /resets\s+(\d{1,2}(?::\d{2})?\s*[ap]m)(?:\s*\(([A-Za-z_]{1,30}(?:\/[A-Za-z_+-]{1,30}){0,2})\))?/i.exec(message)
  return { resetText: reset ? (reset[2] ? `${reset[1].trim()} (${reset[2]})` : reset[1].trim()) : undefined }
}

/**
 * Folds the records of one session: is its last work cut off, and what did it look like.
 * @returns {{ head?: { id?: string, cwd?: string, origin?: string, parent?: string }, kinds: string[], turn: number,
 *   endKind?: string, pending: number, title?: string, danglingCalls: string[], lastUser: string, lastAssistant: string,
 *   lastTime?: number }}
 */
export function classifyLog(records, { torn = false } = {}) {
  let openTurn = null
  let lastTurn = 0
  let lastEnd = null
  let title
  let lastUser = ''
  let lastAssistant = ''
  const calls = new Map()
  const inbox = []
  for (const r of records) {
    const d = r?.data ?? {}
    switch (r?.type) {
      case 'turn/start': openTurn = d.turn; lastTurn = d.turn; lastEnd = null; calls.clear(); break
      case 'turn/end': openTurn = null; lastEnd = d.reason ?? null; calls.clear(); break
      case 'session/title': title = d.title; break
      case 'user/message': {
        const kind = d.source?.kind
        const text = kind === undefined || kind === 'user' ? textOf(d.content) : ''
        if (text) lastUser = text
        break
      }
      case 'assistant/message': {
        const content = d.message?.content ?? []
        const text = textOf(content)
        if (text) lastAssistant = text
        for (const c of content) if (c?.type === 'tool-call') calls.set(c.id, c.name)
        break
      }
      case 'tool/result': calls.delete(d.message?.source?.callId); break
      case 'step/end': calls.clear(); break
      case 'agent/inbox/spliced':
        // Only what was queued for the next TURN counts: notices left for the next step (hooks, reminders, the working
        // directory) stay in a finished session's inbox all the time and say nothing about a cut.
        if (d.target === 'next-turn') inbox.splice(d.start, d.removedCount ?? 0, ...(d.inserted ?? []))
        break
      default:
    }
  }
  const first = records[0]
  const head = first?.type === 'session'
    ? { id: first.id, cwd: first.cwd, origin: first.origin, parent: first.parentSession }
    : undefined
  const kinds = []
  if (openTurn !== null) kinds.push('open-turn')
  else if (lastEnd?.kind === 'interrupted') kinds.push('interrupted')
  // A DSH restart disposes the agent and ends every running turn aborted/disposed (the next load does not rewrite it as interrupted).
  else if (lastEnd?.kind === 'aborted' && lastEnd.reason?.kind === 'disposed') kinds.push('disposed')
  const limit = openTurn === null ? limitStop(lastEnd) : null
  if (limit) kinds.push('limit')
  if (inbox.length > 0) kinds.push('pending-inbox')
  if (torn) kinds.push('torn')
  return {
    head, kinds, limitResetText: limit?.resetText, limitCause: limit?.cause, turn: lastTurn, endKind: lastEnd?.kind, pending: inbox.length, title,
    danglingCalls: [...calls.values()], lastUser: clip(lastUser), lastAssistant: clip(lastAssistant),
    lastTime: records.at(-1)?.time,
  }
}

/** Why a session is listed, in words for the card. */
export function reasonText({ kinds, pending, limitResetText, limitCause }) {
  const parts = []
  if (kinds.includes('limit')) {
    parts.push(limitCause === 'auth' ? 'Stopped by a Claude sign-in or token error' : 'Stopped by the Claude usage limit' + (limitResetText ? ' (resets ' + limitResetText + ')' : ''))
  }
  if (kinds.includes('open-turn')) parts.push('Cut off in the middle of a turn')
  if (kinds.includes('interrupted')) parts.push('The last turn was interrupted by a crash or restart')
  if (kinds.includes('disposed')) parts.push('The turn was ended by a DSH restart')
  if (kinds.includes('pending-inbox')) {
    parts.push(pending + (pending === 1 ? ' queued message never ran' : ' queued messages never ran'))
  }
  if (kinds.includes('torn')) parts.push('The log ends in a half-written entry')
  return parts.join('; ')
}

// ---- scanning the session folders ----------------------------------------------------------------------------------

const tick = () => new Promise((resolve) => setImmediate(resolve))

/**
 * Finds the cut-off top-level sessions under root (the sessions folder).
 * @param {{ root: string, now?: number, startedAt?: number, staleMs?: number, maxAgeMs?: number, liveIds?: Set<string>,
 *   skipIds?: Set<string>, maxLogBytes?: number, maxLiveLogBytes?: number, unzip?: Function | null, fs?: object }} opts
 *   startedAt: when this app started; a log last written before it was written by a process that is gone.
 *   liveIds: sessions this app has seen or has loaded; skipIds: archived sessions.
 *   A live session is listed only for a limit / auth stop (its last turn ended on that error; a live open turn is work, not a cut) and only as that kind;
 *   runningIds() (the sessions working right now) are never listed. A log written less than staleMs ago is listed only for a limit / auth stop. A live session's log
 *   is read only up to maxLiveLogBytes (the whole log is decoded synchronously); a larger one is not checked for a stop.
 *   cache: a Map the caller keeps between scans; a log whose size and last-write time did not change is not read or decoded again.
 * @returns {Promise<{ ok: true, scanned: number, candidates: object[] } | { ok: false, error: string }>}
 */
export async function scanSessionLogs({
  root, now = Date.now(), startedAt, staleMs = STALE_MS, maxAgeMs = MAX_AGE_MS, liveIds = new Set(),
  skipIds = new Set(), runningIds, cache, maxLogBytes = MAX_LOG_BYTES, maxLiveLogBytes = MAX_LIVE_LOG_BYTES, unzip = zlib.zstdDecompressSync, fs: over = {},
}) {
  if (typeof unzip !== 'function') return { ok: false, error: 'no-zstd' }
  const io = { readFile, readdir, stat, ...over }
  let projects
  try { projects = await io.readdir(root, { withFileTypes: true }) } catch { return { ok: false, error: 'no-sessions-dir' } }
  let running = new Set()
  try { running = new Set(runningIds?.() ?? []) } catch { /* the log alone decides */ }
  const kept = cache ? new Set() : undefined
  const candidates = []
  let scanned = 0
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let ids
    try { ids = await io.readdir(join(root, project.name)) } catch { continue }
    for (const id of ids) {
      const file = join(root, project.name, id, SESSION_LOG)
      kept?.add(file)
      if (skipIds.has(id) || (liveIds.has(id) && running.has(id))) continue
      let info
      try { info = await io.stat(file) } catch { continue }
      const lastWrite = Math.round(info.mtimeMs)
      if (now - lastWrite > maxAgeMs || info.size > (liveIds.has(id) ? Math.min(maxLogBytes, maxLiveLogBytes) : maxLogBytes)) { cache?.delete(file); continue }
      const restarted = startedAt !== undefined && lastWrite < startedAt
      const fresh = !restarted && now - lastWrite < staleMs
      let c = cache?.get(file)
      if (c?.lastWrite !== lastWrite || c.size !== info.size) {
        let parsed
        try { parsed = parseLog(await io.readFile(file), { unzip }) } catch { continue }
        scanned++
        await tick()
        c = { lastWrite, size: info.size, ...classifyLog(parsed.records, { torn: parsed.torn }) }
        cache?.set(file, c)
      }
      if (!c.head || c.head.origin === 'subagent') continue
      // A live session is shown for the stop alone: a queued message or a half-written tail is normal while it runs.
      const live = liveIds.has(id)
      // A fresh log may still be written to, except after a limit / auth stop: that turn is over. Listed at once, so an account switch right after the stop finds it.
      const kinds = live || fresh ? c.kinds.filter((k) => k === 'limit') : c.kinds
      if (!kinds.length) continue
      const shown = { ...c, kinds, pending: live || fresh ? 0 : c.pending }
      candidates.push({
        sessionId: id, cwd: c.head.cwd ?? '', title: c.title ?? '', lastWrite, kinds, limitResetText: c.limitResetText, reason: reasonText(shown),
        ...(c.limitCause ? { limitCause: c.limitCause } : {}),
        turn: c.turn, danglingCalls: c.danglingCalls, pending: shown.pending, lastUser: c.lastUser, lastAssistant: c.lastAssistant,
      })
    }
  }
  if (cache) for (const file of cache.keys()) if (!kept.has(file)) cache.delete(file)
  candidates.sort((a, b) => a.lastWrite - b.lastWrite || a.sessionId.localeCompare(b.sessionId))
  return { ok: true, scanned, candidates }
}

// ---- dismissed sessions --------------------------------------------------------------------------------------------

/**
 * Sessions the user dismissed or resumed, by session id and the log's last-write time: a session is quiet while its log has not
 * been written since; a newer write (it ran again and was cut again) is a new case. Persisted through io ({ read, write }).
 */
export function createDismissals({ io, now = Date.now, retentionMs = DISMISS_RETENTION_MS } = {}) {
  let items = {}
  const prune = () => {
    for (const [id, rec] of Object.entries(items)) if (now() - rec.at > retentionMs) delete items[id]
  }
  try {
    const data = JSON.parse(io?.read() ?? 'null')
    if (data?.v === 1 && data.items && typeof data.items === 'object') {
      for (const [id, rec] of Object.entries(data.items)) {
        if (Number.isFinite(rec?.lastWrite) && Number.isFinite(rec?.at)) items[id] = { lastWrite: rec.lastWrite, at: rec.at }
      }
    }
  } catch { items = {} }
  prune()
  return {
    has: (sessionId, lastWrite) => items[sessionId] !== undefined && lastWrite <= items[sessionId].lastWrite,
    add(sessionId, lastWrite) {
      items[sessionId] = { lastWrite: Math.max(lastWrite, items[sessionId]?.lastWrite ?? 0), at: now() }
      prune()
      try { io?.write(JSON.stringify({ v: 1, items })) } catch { /* kept in memory for this run */ }
    },
    get size() { return Object.keys(items).length },
  }
}

/** payload.kinds of the one pinned "Session limit reached" item (not a session: its sessionId is ''). */
export const LIMIT_SIGNIN = 'limit-signin'
export const LIMIT_STATES = ['idle', 'awaiting-email', 'opening', 'awaiting-code', 'verifying', 'signed-in', 'failed']
export const isLimitSignin = (item) => item?.type === 'paused' && Array.isArray(item.payload?.kinds) && item.payload.kinds.includes(LIMIT_SIGNIN)
/** The title of the pinned card by what stopped the sessions: the usage limit, a sign-in / token error (all of them), or a mix (client.js cardTitle words the same). */
export const limitCardTitle = (count, authCount) => (authCount > 0 && authCount >= count ? 'Sign-in expired' : authCount > 0 ? 'Session limit or sign-in expired' : 'Session limit reached')

// ---- the list ------------------------------------------------------------------------------------------------------

const payloadOf = (c) => ({
  lastWrite: c.lastWrite, kinds: c.kinds, reason: c.reason, turn: c.turn, danglingCalls: c.danglingCalls,
  pending: c.pending, lastUser: c.lastUser, lastAssistant: c.lastAssistant,
  ...(c.limitResetText ? { limitResetText: c.limitResetText } : {}),
  ...(c.limitCause ? { limitCause: c.limitCause } : {}),
})

/**
 * Keeps the open 'paused' items of the store in step with a scan: a new cut-off session gets an item, a changed one is updated in
 * place, one that is not cut off any more (or was dismissed) is resolved. A failed scan changes nothing. Scans never overlap.
 * @param {{ store: any, scan: () => Promise<any>, dismissals: ReturnType<typeof createDismissals>, log?: (line: string) => void }} deps
 */
export function createPausedTracker({ store, scan, dismissals, heldIds = () => new Set(), limitRunning = () => false, log = () => {} }) {
  let running
  // The pinned item is dismissed ('Not now') until no limit card is left; kept in memory (an app restart brings the card back, which is harmless).
  let pinnedDismissed = false
  // The store is persisted but a sign-in run is not: a pinned card restored mid-run has no run behind it (Cancel and Submit would answer no-run forever).
  // The first successful scan of this tracker (app start) resets such a state to idle; later scans leave the run's state alone.
  let pinnedChecked = false
  const IN_FLIGHT = ['awaiting-email', 'opening', 'awaiting-code', 'verifying']
  async function run() {
    let result
    try { result = await scan() } catch (error) {
      log('paused scan failed: ' + String(error?.message ?? error))
      return { ok: false, error: 'scan-failed' }
    }
    if (!result?.ok) return { ok: false, error: result?.error ?? 'scan-failed' }
    const held = heldIds() // a session on hold is parked on purpose, not cut off
    const wanted = result.candidates.filter((c) => !dismissals.has(c.sessionId, c.lastWrite) && !held.has(c.sessionId))
    const openPaused = store.list({ status: 'open' }).filter((i) => i.type === 'paused')
    let pinned = openPaused.find(isLimitSignin)
    // A live sign-in run in this process owns the pinned card: its logout makes every limit session look recovered, so the scan must not close or reset it.
    const runLive = Boolean(limitRunning())
    if (!pinnedChecked && !runLive) {
      pinnedChecked = true
      if (pinned && IN_FLIGHT.includes(pinned.payload?.state)) {
        const reset = { ...pinned.payload, state: 'idle', note: '' }
        store.update(pinned.id, { payload: reset })
        pinned = { ...pinned, payload: reset }
      }
    }
    const open = new Map(openPaused.filter((i) => !isLimitSignin(i)).map((i) => [i.sessionId, i]))
    let added = 0
    let updated = 0
    let resolved = 0
    for (const c of wanted) {
      const have = open.get(c.sessionId)
      open.delete(c.sessionId)
      if (!have) {
        store.add({ type: 'paused', sessionId: c.sessionId, sessionTitle: c.title, workspace: c.cwd, payload: payloadOf(c) })
        added++
      } else if (JSON.stringify(have.payload) !== JSON.stringify(payloadOf(c))) {
        store.update(have.id, { sessionTitle: c.title, workspace: c.cwd, payload: payloadOf(c) })
        updated++
      }
    }
    // A card of the idle check (kinds ['idle']) is about a session that is NOT cut off: the scan never closes it (the user, a resume or the session itself does).
    for (const gone of open.values()) if (!gone.payload?.kinds?.includes('idle') && store.resolve(gone.id, { kind: 'recovered', by: 'scan' })) resolved++
    // The pinned sign-in card: one per app while at least one limit card is open; count follows, state and note belong to the sign-in run.
    const limited = wanted.filter((c) => c.kinds.includes('limit'))
    const limitCount = limited.length
    const authCount = limited.filter((c) => c.limitCause === 'auth').length // the card words itself for sign-in errors vs the usage limit
    if (limitCount === 0) pinnedDismissed = false
    if (pinned && limitCount === 0 && runLive) { /* keep the card (code box, Cancel) until the run ends; the next scan resolves it */ }
    else if (pinned && limitCount === 0) store.resolve(pinned.id, { kind: 'recovered', by: 'scan' })
    else if (pinned) {
      const title = limitCardTitle(limitCount, authCount)
      if (pinned.payload?.count !== limitCount || (pinned.payload?.authCount ?? 0) !== authCount || pinned.sessionTitle !== title) store.update(pinned.id, { sessionTitle: title, payload: { ...pinned.payload, count: limitCount, authCount } })
    } else if (limitCount > 0 && !pinnedDismissed) {
      store.add({ type: 'paused', sessionId: '', sessionTitle: limitCardTitle(limitCount, authCount), workspace: '', payload: { kinds: [LIMIT_SIGNIN], count: limitCount, authCount, state: 'idle', note: '' } })
    }
    if (added || resolved) log('paused sessions: ' + added + ' new, ' + resolved + ' no longer cut off')
    return { ok: true, added, updated, resolved, total: wanted.length }
  }
  return {
    /**
     * Sets state and/or note on the open pinned item (the sign-in run calls this). state must be one of LIMIT_STATES, note is clipped text.
     * @returns {boolean} false when there is no open pinned item or the state is unknown
     */
    setPinned({ state, note } = {}) {
      const pinned = store.list({ status: 'open' }).find(isLimitSignin)
      if (!pinned || (state !== undefined && !LIMIT_STATES.includes(state))) return false
      const next = { ...pinned.payload }
      if (state !== undefined) next.state = state
      if (note !== undefined) next.note = clip(String(note), 300)
      return store.update(pinned.id, { payload: next })
    },
    /** { fresh: true }: a scan already in flight may predate the caller's event, so wait for it and then run one more (a single run when none is in flight). */
    scan(opts) {
      if (opts?.fresh === true && running) { const prior = running; return prior.then(() => this.scan(), () => this.scan()) }
      running ??= run().finally(() => { running = undefined })
      return running
    },
    /** The item was resumed or dismissed: its session stays out of the list until its log is written again. */
    markHandled(item) {
      if (isLimitSignin(item)) { pinnedDismissed = true; return }
      if (typeof item?.sessionId === 'string' && Number.isFinite(item.payload?.lastWrite)) {
        dismissals.add(item.sessionId, item.payload.lastWrite)
      }
    },
  }
}
