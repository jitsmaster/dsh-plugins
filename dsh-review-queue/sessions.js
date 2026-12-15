/**
 * "N working / M open": how many sessions of this DSH app are working and how many are open (every top-level session that is
 * not archived, not blank). The numbers come from the session controller's list, the same list as the running-sessions route (userpause.js), so a session is "top level" by
 * the same rule. A session is working when a turn is running in it OR the host reports other activity for it (activityOf: the
 * `workspace/session-activity` answer, which names a running background job, an active automation task or a running subagent). runningIds() stays
 * the sessions with a turn running only. A list call is not free, so the answer is cached for 2 s and one call is in flight at most.
 *
 * Nobody is asked while nobody looks: the list is only fetched when touch() was called in the last 60 s (a snapshot request of an open overlay or of the
 * phone, or the hub saying somebody looks); the last numbers stay meanwhile. current() never waits: it gives the last numbers (undefined while they are
 * unknown: no controller, or no answer yet) and starts a refresh when they are older than the cache time. refresh() is what a timer can call. Listeners hear a change of the numbers only, at most once per minEmitMs (a change
 * that comes sooner is told by the next refresh after that); a count change never touches the queue's snapshotId.
 */
import { isTopLevel } from './userpause.js'

export const SESSIONS_TTL_MS = 2000
export const SESSIONS_MIN_EMIT_MS = 3000
export const SESSIONS_INTEREST_MS = 60_000
export const SESSIONS_LIST_GRACE_MS = 1000 // a list call that ignores its signal is given up this long after the signal's time
export const SESSIONS_GONE_SPAN_MS = 30_000 // a session counts as unlisted only after the host's list lacked it for this long
export const SESSIONS_ACTIVITY_BATCH = 8 // activity lookups of sessions without a turn run this many at a time
export const SESSIONS_ACTIVITY_TIMEOUT_MS = 2000 // one activity lookup is given up after this long (the session then counts as not working)
const LIST_TIMEOUT_MS = 10_000

const safe = (fn) => { try { return fn() } catch { return undefined } }
/**
 * The open sessions of a controller list answer: an object with an id, top level, not blank (a session running its first turn is not blank in the Host list), not archived
 * (archived: a Set of ids). Anything else is skipped, never thrown on. undefined when the answer has no items array. Shared by the counter and by the follow-up candidates (follow-up.js).
 */
export function openSessionItems(listed, archived) {
  if (!Array.isArray(listed?.items)) return undefined
  return listed.items.filter((i) => i && typeof i === 'object' && typeof i.sessionId === 'string' && isTopLevel(i) && i.blank !== true && !archived.has(i.sessionId))
}
/** "<working>/<open>" of the numbers, '' while they are unknown: the one form of them that long-poll tokens, the agent and the hub compare. */
/** A short key of which open items carry the archivable flag (empty when none does): it is the 7th part of the token, so a flag that appears or goes wakes the poll. */
export const archKeyOf = (open) => {
  const ids = (Array.isArray(open) ? open : []).filter((i) => i && i.archivable === true).map((i) => String(i.id)).sort()
  if (!ids.length) return ''
  let h = 5381
  for (const ch of ids.join(',')) h = (Math.imul(h, 33) + ch.charCodeAt(0)) >>> 0
  return h.toString(36)
}
const sameIds = (a, b) => !!a === !!b && (!a || (a.size === b.size && [...a].every((x) => b.has(x))))
export const sessionsKey = (v) => (Number.isFinite(v?.working) && Number.isFinite(v?.open) ? v.working + '/' + v.open : '')

/**
 * @param {{ controllerOf: () => any, registryOf?: () => any, activityOf?: (sessionId: string) => Promise<Array<{ kind: string }>>, now?: () => number, ttlMs?: number, minEmitMs?: number, timeoutMs?: number, log?: (line: string) => void }} deps
 * @returns {{ current: () => { working: number, open: number } | undefined, runningIds: () => Set<string> | undefined, refresh: () => Promise<void>, onChange: (l: () => void) => () => void }}
 */
export function createSessionCounter({ controllerOf, registryOf = () => undefined, activityOf = undefined, now = Date.now, ttlMs = SESSIONS_TTL_MS, minEmitMs = SESSIONS_MIN_EMIT_MS, interestMs = SESSIONS_INTEREST_MS, goneSpanMs = SESSIONS_GONE_SPAN_MS, timeoutMs = LIST_TIMEOUT_MS, activityTimeoutMs = SESSIONS_ACTIVITY_TIMEOUT_MS, graceMs = SESSIONS_LIST_GRACE_MS, log = () => {} }) {
  let value
  let running // the ids of the sessions with a turn running at the last answer (undefined while unknown)
  let known // the ids of every session the host listed at the last answer (undefined while unknown)
  let knownAt = -Infinity // when that answer arrived
  let streakStart = -Infinity // when the current unbroken run of list answers began (a gap longer than the interest time starts a new run)
  let prevAnswerAt = -Infinity // the answer before the latest one within the current run (-Infinity when the latest is the first)
  const seenAt = new Map() // sessionId -> time of the latest answer that listed it (only ids seen in the last goneSpanMs are kept)
  let startedAt = -Infinity
  let touchedAt = -Infinity // when somebody last looked
  let inflight
  let generation = 0 // a call that was given up has an older number: its late answer is ignored
  let lastEmitAt = -Infinity
  let dirty = false // a change that was not told yet (it came inside the rate limit)
  const listeners = new Set()

  /** True when the host reports activity (job, automation, subagent...) for the session. Never throws; a failed or slow lookup is "not working" and logs a code only. */
  async function hasActivity(sessionId) {
    let timer
    try {
      const answer = await Promise.race([
        Promise.resolve().then(() => activityOf(sessionId)),
        new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), activityTimeoutMs); timer.unref?.() }),
      ])
      return Array.isArray(answer) && answer.length > 0
    } catch (error) {
      log('sessions: activity lookup failed (' + String(error?.code ?? error?.name ?? 'error').slice(0, 40) + ')')
      return false
    } finally { clearTimeout(timer) }
  }
  /** How many of the sessions (no turn running) have other activity. */
  async function countActive(sessions) {
    if (typeof activityOf !== 'function') return 0
    let n = 0
    for (let i = 0; i < sessions.length; i += SESSIONS_ACTIVITY_BATCH) {
      const answers = await Promise.all(sessions.slice(i, i + SESSIONS_ACTIVITY_BATCH).map((s) => hasActivity(s.sessionId)))
      n += answers.filter(Boolean).length
    }
    return n
  }

  const emit = () => {
    lastEmitAt = now()
    dirty = false
    for (const l of [...listeners]) { try { l() } catch { /* one bad listener must not stop the others */ } }
  }

  async function load() {
    const controller = safe(controllerOf)
    if (typeof controller?.list !== 'function') { value = undefined; running = undefined; known = undefined; return }
    const listed = await controller.list({}, AbortSignal.timeout(timeoutMs))
    const archived = new Set((safe(() => registryOf()?.archivedSessionIds) ?? []).map(String))
    const open = openSessionItems(listed, archived)
    if (!open) return undefined
    // Every listed session, archived and child ones too: a session is gone only when the host no longer lists it at all.
    const knownNow = new Set(listed.items.filter((i) => i && typeof i === 'object' && typeof i.sessionId === 'string').map((i) => i.sessionId))
    const turning = open.filter((i) => i.running === true)
    const active = await countActive(open.filter((i) => i.running !== true))
    return { working: turning.length + active, open: open.length, ids: new Set(turning.map((i) => i.sessionId)), known: knownNow }
  }

  async function run(mine) {
    const before = sessionsKey(value)
    try {
      const next = await load()
      if (mine !== generation) return
      if (next) {
        if (!sameIds(running, next.ids)) dirty = true // the known ids alone wake nobody: child and blank sessions come and go often, and the next snapshot reads them anyway
        value = { working: next.working, open: next.open }; running = next.ids
        const at = now()
        if (at - knownAt > interestMs) { streakStart = at; prevAnswerAt = -Infinity; seenAt.clear() } // the counter stopped listing while nobody looked: what was seen before says nothing
        else prevAnswerAt = knownAt
        for (const id of next.known) seenAt.set(id, at)
        for (const [id, seen] of seenAt) if (seen < Math.min(at - goneSpanMs, prevAnswerAt)) seenAt.delete(id) // older than the span and than the previous answer: the run start bounds it just as well
        known = next.known; knownAt = at
      }
    } catch (error) {
      if (mine !== generation) return
      // The code only: an error message can carry a path or content. The last known numbers stay.
      log('sessions: count failed (' + String(error?.code ?? error?.name ?? 'error').slice(0, 40) + ')')
    }
    if (sessionsKey(value) !== before) dirty = true
    if (dirty && now() - lastEmitAt >= minEmitMs) emit()
  }

  function refresh() {
    if (inflight) return inflight
    if (now() - touchedAt > interestMs || now() - startedAt < ttlMs) return Promise.resolve()
    startedAt = now()
    const mine = ++generation
    // The call is bounded by its signal, but a controller may ignore it: without this limit one call that never answers would freeze the numbers for good.
    let timer
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => { log('sessions: count failed (timeout)'); resolve() }, timeoutMs + graceMs)
      timer.unref?.()
    })
    inflight = Promise.race([run(mine), limit]).finally(() => { clearTimeout(timer); if (generation === mine) inflight = undefined })
    return inflight
  }

  return {
    /** Somebody looks at the numbers now (keeps them fresh for the next minute). */
    touch() { touchedAt = now() },
    current() {
      void refresh()
      return value
    },
    /** The ids of the top-level sessions with a turn running (a Set; undefined while unknown). Like current(), never waits. */
    runningIds() {
      void refresh()
      return running
    },
    /** The ids of every session the host lists, archived and child ones included (a Set; undefined while unknown). Like current(), never waits. */
    knownIds() {
      void refresh()
      return known && now() - knownAt <= interestMs ? known : undefined // the counter stops listing when nobody looks: an older answer says nothing about sessions created since
    },
    /**
     * True when the host's list did not hold this session for at least goneSpanMs: it is absent from the latest answer, and neither the last time any answer listed
     * it nor the start of the current unbroken run of answers is closer than the span (a host that lists a subset while loading is not a deleted session).
     * Reads the state only; knownIds() is what starts a refresh.
     */
    isUnlisted(sessionId) {
      if (!known || now() - knownAt > interestMs || known.has(sessionId)) return false
      if (!(prevAnswerAt >= streakStart) || (seenAt.get(sessionId) ?? -Infinity) >= prevAnswerAt) return false // the answer before this one must have lacked it too: one sparse answer never counts
      return knownAt - Math.max(streakStart, seenAt.get(sessionId) ?? -Infinity) >= goneSpanMs
    },
    refresh,
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
