/**
 * The `reviewQueue` service: the one API the sidebar, the overlay and (later) voice all use. It owns no state of its
 * own except the focused item; items live in the store and pending requests in capture.
 */
import { randomUUID } from 'node:crypto'
import { safeReason } from './tip.js'
import { spokenFor, titleFor, fullTextFor, chunkForSpeech, tipSentences } from './speech.js'
import { riskOf } from './risk.js'
import { createTodos } from './todo.js'
import { MAX_DICTATION, MAX_TODO, PROMPT_TIMEOUT_MS, codeOf, isSentFollowUp } from './follow-up-shared.js'
import { listFollowUpSessions } from './follow-up.js'
import { RESUME_CONCURRENCY, RESUME_PROMPT, isLimitSignin } from './paused.js'
import { listRunningSessions } from './userpause.js'
import { isSessionId } from './thread.js'
import { postKeyOf } from './post-key.js'
import { archKeyOf } from './sessions.js'
import { todoStatesOf } from './todo-states.js'
import { createTriageReview } from './triage-review.js'
import { createHandoffFollow } from './handoff-follow.js'
import { createTipSurveys, surveyCard } from './tip-survey.js'
import { openOfSession } from './detached-expiry.js'

const MAX_REPLY = 4000
/** reading === 'tip:<id>' while the tip of the day is read aloud (lib/client.js keeps its own copy of the string: it is one self-contained script). */
export const TIP_READING = 'tip:'
const MAX_POST_KEYS = 200 // idempotency keys of accepted phone posts that are remembered
const POST_KEY_TTL_MS = 10 * 60_000
const PR_VERDICT_TTL_MS = 30_000 // how long a PR guard verdict is trusted by the snapshot's archivable flag (the guard has its own cache)
const RUNNING_POLL_LIST_MS = 5_000 // the session list call of runningSessions (Resume all asks every 3 s)
const RUNNING_SHARE_MS = 1_500 // an answer of runningSessions is reused this long after it completed (several lanes or windows ask on the same rhythm)
const RUNNING_LIST_LIMIT_MS = RUNNING_POLL_LIST_MS + 1_000 // a list call that has not answered by then fails for every caller sharing it
const GONE_GRACE_MS = 60_000 // a resolved item is judged "session gone" only this long after it was resolved (a session just created may not be listed yet)
const GONE_MAX_WRITES = 500 // flag changes written per snapshot, in ONE batch (one save, one wake-up)
const TYPES = ['question', 'permission', 'completed', 'pr-merged', 'archive', 'todo', 'paused', 'onhold', 'pr-status', 'dream']
/** A todo being started, a session paused by a restart, a session on hold (each has its own count or queue) or a PR status digest with no row that needs the user is not waiting on the user. */
const needsUser = (item) => (item.type !== 'paused' || isLimitSignin(item)) && item.type !== 'onhold' && item.type !== 'dream' && !(item.type === 'todo' && item.state === 'starting') && !(item.type === 'pr-status' && !(item.payload?.needsYou > 0))
const DREAM_MAX_CHANGES = 20
const FOLLOW_UP_MAX_LIMIT = 1000
// Memory/performance guard: the caller's session limit is a whole number from 1 to 1000, so a huge value cannot make one call build a giant list.
// Anything else (0, negative, NaN, not a number) is undefined, which makes the list use its default.
const clampFollowUpLimit = (limit) => (typeof limit === 'number' && limit >= 1 ? Math.min(Math.floor(limit), FOLLOW_UP_MAX_LIMIT) : undefined)
const dreamText = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

// Show/hide commands for the browsers. The default state is module-level so that re-creating the queue inside one server run
// (a plugin reload) does not reset the sequence: a tab that already saw seq N would otherwise ignore every later command.
// A caller that hosts several apps in one process (tests) passes its own { seq, cmd } per service.
const sharedUi = { seq: 0, cmd: undefined }

export function createReviewQueue({ store, capture, controllerOf, modelsOf = () => undefined, instanceId, registryOf = () => undefined, prGuardOf = () => undefined, speaker, llm, tuner, cleaner, todoImages, tips, tipExpand, tipSurvey: givenSurvey, tipSurveyDeps, prChase, prFollow, sessions, titlesOf, snippetsOf, sparcText, suggestTimeoutMs, log, triageApi, aiReportOf, handoffFollowOf = () => undefined, ticketTitleOf, defaultModelOf, queueOrderIo, paused, limitSignIn, onHold, threadOf, archiveOfferEnabled = () => true, posting = new Set(), ui = sharedUi, now = Date.now, uuid = () => randomUUID().slice(0, 8) }) {
  // The sessions a follow-up todo can go to: this app's own (the hub gives a card the union of every app's instead). snippetsOf is optional.
  const attempt = (fn, what) => { try { return fn() } catch (error) { log?.('follow-up: ' + what + ' unavailable: ' + codeOf(error)); return undefined } }
  // opts.fresh: true never answers a failed list read from the kept list (PR Follow archives sessions from the list: an unreadable one must archive nothing).
  // opts.query: the words of the follow-up (a ticket number in them may decide without snippets); opts.snippets false: none are read (the hub asks so while a number may still decide).
  // The last good session list, given when the host is too busy to list sessions. One per effective limit (not per snippets flag): a stale list must be one made for the same limit
  // (PR Follow asks for 500 sessions, the dropdown and the phone for 60), or one caller would be given the other's list.
  const listMemories = new Map()
  const listMemoryFor = (limit) => {
    const key = limit ?? 'default'
    if (!listMemories.has(key)) listMemories.set(key, {})
    return listMemories.get(key)
  }
  const followUpSessions = (opts = {}) => listFollowUpSessions({ memory: listMemoryFor(clampFollowUpLimit(opts?.limit)), now, controller: attempt(controllerOf, 'controller'), registry: attempt(registryOf, 'registry'), titlesOf, snippetsOf: opts?.snippets === false ? undefined : snippetsOf, query: opts?.query, limit: clampFollowUpLimit(opts?.limit), fresh: opts?.fresh === true, log })
  const todos = createTodos({ store, controllerOf, modelsOf, registryOf, defaultModelOf, images: todoImages, llm, titlesOf, sessionsOf: followUpSessions, now, sparcText, suggestTimeoutMs, uuid, log, ticketTitleOf })
  const NO_LIMIT_SIGNIN = { ok: false, error: 'no-limit-signin' }
  const resuming = new Set() // paused items whose resume prompt is on its way
  let limitResumeRun // the limit Resume all in flight (a second call shares it)
  let limitResumeScoped = false // that run was limited to some item ids
  // posting: sessions whose phone follow-up or mark-wrong correction is on its way (a second post would send the prompt twice)
  const postKeys = new Map() // idempotency key of an accepted post -> { at, result }: a repeat (the phone's retry after a lost answer) is answered, not prompted again
  let runningCall // the last runningSessions list: { done, doneAt, promise }
  let tuning = false // a Tune prompt call is on its way: one at a time per service (each is a paid model call)
  let cleanCall // the dictation cleanup in flight, { ac, superseded }: one at a time per service (a paid model call); a newer call aborts it
  // The queue order switch: 'oldest' (default) or 'tier'. Persisted through queueOrderIo; anything unreadable fails closed to 'oldest'.
  let order = 'oldest'
  try { const raw = queueOrderIo?.read(); if (raw && JSON.parse(raw)?.order === 'tier') order = 'tier' } catch { /* fail closed */ }
  store.setOrder?.(order)
  /** The open items in the order the cards show (voice numbers and next must match the screen). */
  const openNow = () => store.snapshot({ order }).open
  let focusId
  let reading // id of the item being read aloud
  let readOpen = false // the item being read was in the queue when reading started
  let readSeq = 0 // a read that was replaced or stopped must not clear the state of its successor
  let lastReadId // the item the last successful read started on (for "read again")
  const listeners = new Set()
  const emit = () => { for (const l of [...listeners]) { try { l() } catch { /* ignore */ } } }
  const dreamWaiters = new Map() // dream card id -> settle(decision): the /dream command of dsh-dreaming waits for the user's Apply or Reject
  // A tip that a model call finished and new session numbers wake the long polls (neither touches the store, so the snapshotId stays).
  try { tips?.onChange?.(emit) } catch { /* the tip is a bonus */ }
  // "Find places" surveys (tip-survey.js): one handed in (tests, subscribed like the tips), else built over this service's own todos and store from tipSurveyDeps; a change wakes the long polls.
  let tipSurvey = givenSurvey
  try { if (tipSurvey) tipSurvey.onChange?.(emit); else if (tipSurveyDeps) tipSurvey = createTipSurveys({ todos, store, ...tipSurveyDeps, onChange: emit }) } catch { /* the survey is a bonus */ }
  // The numbers have a listener set of their own: only a screen that shows THIS app's numbers (the standalone long poll) waits for them. In hub mode the screen shows the hub's sum,
  // so a local change must not wake (and re-issue) the hub long poll through the ordinary listeners.
  const sessionListeners = new Set()
  try { sessions?.onChange?.(() => { for (const l of [...sessionListeners]) { try { l() } catch { /* ignore */ } } }) } catch { /* so are the numbers */ }
  const isTipReading = () => typeof reading === 'string' && reading.startsWith(TIP_READING)
  /** Starts speaking for the reading key (an item id or 'tip:<id>'); the end of that speech clears the state only if nothing replaced it. { ok } | { ok: false, error } */
  const speakAs = (key, chunks, open) => {
    const token = readSeq + 1
    const result = speaker.speak(chunks, {
      onEnd: () => { if (readSeq === token && reading === key) { reading = undefined; emit() } },
    })
    if (!result?.ok) return { ok: false, error: result?.error ?? 'no-speaker' }
    readSeq = token
    reading = key
    readOpen = open
    emit()
    return { ok: true }
  }

  // The store tells us about every change; a focused item that left the queue drops its focus.
  const risksOf = (item) => (item.type === 'permission' ? riskOf({ toolName: item.payload?.toolName, detail: item.payload?.detail ?? item.payload?.summary, path: item.payload?.path, workspace: item.workspace }) : undefined)
  const stopReading = () => {
    readSeq++
    try { speaker?.stop() } catch { /* nothing to stop */ }
    reading = undefined
  }
  store.onChange(() => {
    if (focusId !== undefined && store.get(focusId)?.status !== 'open') focusId = undefined
    // A dream card closed any other way (dismissed, cancelled by a restart) means nothing is applied.
    for (const [id, settle] of [...dreamWaiters]) if (store.get(id)?.status !== 'open') settle('gone')
    // A message nobody is waiting for any more is not read on.
    if (reading !== undefined && readOpen && store.get(reading)?.status !== 'open') stopReading()
    // The tip is only on screen while the list is empty: an item arriving ends its reading.
    if (isTipReading() && store.snapshot().open.length) stopReading()
    emit()
  })

  const openItem = (id) => {
    const item = store.get(id)
    return item?.status === 'open' ? item : undefined
  }

  /** The refusal for the poll session of a PR that is still open (asked of dsh-hooks-tts's prArchiveGuard; without that plugin nothing is refused), else undefined. strict (the PR Follow archive): a guard that throws refuses too (pr-guard-failed) instead of letting the archive through. */
  const prOpenRefusal = async (sessionId, { strict = false } = {}) => {
    try {
      const verdict = await prGuardOf()?.check(sessionId)
      if (!verdict?.protected) return undefined
      const message = verdict.status === 'handover'
        ? `PR ${verdict.prId} was just created: this session is still handing it over (hand-over notes, PR session and follow-up session), so it is not archived yet.`
        : `PR ${verdict.prId} is still open: its session keeps polling for review comments until the PR is merged or abandoned.`
      return { ok: false, error: 'pr-open', message }
    } catch { return strict ? { ok: false, error: 'pr-guard-failed', message: 'The PR guard could not be asked, so the session is not archived.' } : undefined }
  }

  /**
   * Archives a session by its id (running work is stopped), after the PR guard's check. The open done / merged-PR / archive-offer cards of that session are then closed as archived (they have nothing left to offer);
   * its open question and permission cards are closed too (through capture, which settles the pending request), so they leave at once. The one step behind the chat view's Archive button and the PR Follow approval archive.
   * strict (the PR Follow approval archive, where nobody looks at the card): fails closed - a session with an open question or permission card is not archived (session-asking), and a PR guard that throws refuses (pr-guard-failed).
   */
  async function archiveSessionAndCards(sessionId, { strict = false, stopActivity = true } = {}) {
    const registry = registryOf()
    if (typeof registry?.archiveSession !== 'function') return { ok: false, error: 'no-registry' }
    const closable = (i) => i.sessionId === sessionId && (i.type === 'completed' || i.type === 'pr-merged' || i.type === 'archive')
    const askingOf = (i) => i.sessionId === sessionId && (i.type === 'question' || i.type === 'permission')
    const strictRefusal = () => {
      if (!strict) return undefined
      if (store.snapshot().open.some(askingOf)) return { ok: false, error: 'session-asking' }
      // any other open card of the session (held, paused, limit sign-in, follow-up todo, ...) means it is not done with: only the cards that are closed below do not block.
      if (store.snapshot().open.some((i) => i.sessionId === sessionId && !closable(i))) return { ok: false, error: 'session-busy' }
      return undefined
    }
    const early = strictRefusal()
    if (early) return early
    const refusal = await prOpenRefusal(sessionId, { strict })
    if (refusal) return refusal
    const late = strictRefusal() // a card may have appeared while the guard was awaited
    if (late) return late
    try {
      await registry.archiveSession(sessionId, { stopActivity })
    } catch (error) {
      if (error?.name === 'WorkspaceUnknownSessionError') {
        for (const open of store.snapshot().open) if (closable(open)) store.resolve(open.id, { kind: 'session-ended' })
        log?.('service: items of session ' + sessionId + ' closed as session-ended: DSH does not know it (archive-session)')
        return { ok: false, error: 'no-session' }
      }
      return { ok: false, error: String(error?.message ?? error) }
    }
    const archived = { kind: 'archived', by: 'card' }
    for (const open of store.snapshot().open) {
      if (closable(open)) store.resolve(open.id, archived)
      else if (askingOf(open)) { // the session is gone: its question or permission card goes with it, through capture when that holds the pending request (so none is left waiting)
        let closed = false
        try { closed = capture?.closeOpen?.(open.id, archived, 'its session was archived') === true } catch { /* the store below decides */ }
        if (!closed) store.resolve(open.id, archived)
      }
    }
    return { ok: true }
  }

  // Per-session verdict of the PR guard, kept so the synchronous snapshot() can tell whether the Archive session button is allowed: sessionId -> { open, at }. Unknown = not archivable.
  const prVerdicts = new Map()
  const prAsking = new Set()
  const askPrGuard = (sessionId) => {
    if (prAsking.has(sessionId)) return
    prAsking.add(sessionId)
    Promise.resolve().then(() => prGuardOf()?.check(sessionId)).then((v) => ({ open: v?.protected === true }), () => ({ open: false })) // no guard (plugin missing) or a throw: nothing is protected, as prOpenRefusal
      .then((verdict) => { const was = prVerdicts.get(sessionId); prVerdicts.set(sessionId, { ...verdict, at: now() }); if (was?.open !== verdict.open) emit(); while (prVerdicts.size > 500) prVerdicts.delete(prVerdicts.keys().next().value) })
      .finally(() => prAsking.delete(sessionId))
  }
  /** Whether the open item's session may be archived with one click: it has a session, is no todo, no turn of it is running and its PR (if it polls one) is not open. Never waits; unknown is false. */
  const archivableOf = (item, running) => {
    if (item.type === 'todo' || typeof item.sessionId !== 'string' || item.sessionId === '' || running?.has(item.sessionId)) return false
    const v = prVerdicts.get(item.sessionId)
    if (!v || now() - v.at >= PR_VERDICT_TTL_MS) askPrGuard(item.sessionId) // asked even while the running list is unknown, so both answers arrive together
    return !!running && !!v && !v.open
  }

  /** A todo has no session of its own yet, whatever its sessionId says; only a follow-up that was sent has (the session it went to). */
  const hasSession = (item) => isSentFollowUp(item) || (item.type !== 'todo' && typeof item.sessionId === 'string' && item.sessionId !== '')

  /**
   * Queues the text as a prompt of the item's session; undefined when sent, else the refusal { ok: false, error }. A session this app's controller
   * does not know is no-session; any other controller failure is the fixed code post-failed (its text can carry a path or content and goes to a
   * phone): only its code or name is logged.
   */
  const promptSession = async (item, text, images) => {
    const body = typeof text === 'string' ? text.trim() : ''
    // Pasted images (ids of todo-images.js, as the new-todo form) follow the text as image parts; a message may be images alone.
    let imageIds = []
    if (images !== undefined && images !== null) {
      if (!todoImages) { if (!Array.isArray(images) || images.length) return { ok: false, error: 'bad-images' } } else {
        const checked = todoImages.check(images)
        if (!checked.ok) return { ok: false, error: checked.error }
        imageIds = checked.ids
      }
    }
    if (!body && !imageIds.length) return { ok: false, error: 'empty' }
    if (body.length > MAX_REPLY) return { ok: false, error: 'too-long' }
    const controller = controllerOf()
    if (!controller?.prompt) return { ok: false, error: 'no-controller' }
    let imageParts = []
    if (imageIds.length) {
      try { imageParts = todoImages.load(imageIds) } catch { return { ok: false, error: 'unknown-image' } } // a picture that is gone fails the send before anything is delivered
    }
    const startedAt = now()
    const trace = (outcome) => log?.('post: item ' + String(item.id).slice(0, 40) + ' session ' + String(item.sessionId).replace(/[^A-Za-z0-9_-]/g, '?').slice(0, 60) + ' chars ' + body.length + ' ' + outcome + ' after ' + (now() - startedAt) + ' ms') // never the text
    try {
      const ack = await controller.prompt({ requestId: 'review-' + uuid(), sessionId: item.sessionId, mode: 'queue', content: [...(body ? [{ type: 'text', text: body }] : []), ...imageParts] }, AbortSignal.timeout(PROMPT_TIMEOUT_MS)) // the Remote method requires a caller signal
      trace(ack?.accepted === true ? 'accepted by DSH' : 'answered without accepted=true: ' + String(JSON.stringify(ack)).slice(0, 80))
      if (imageIds.length) try { todoImages.remove(imageIds) } catch { /* the weekly prune gets it */ } // the session has them now
    } catch (error) {
      trace('failed: ' + String(error?.code ?? error?.name ?? 'error').slice(0, 40))
      // The controller of this app does not know the session: the card says so in words, and the item stays for an app that does.
      if (error?.code === 'session/not-found') return { ok: false, error: 'no-session' }
      return { ok: false, error: 'post-failed' }
    }
    return undefined
  }

  /** The answer for a key whose first attempt was accepted (and is still remembered), else undefined. */
  const seenPostKey = (key) => {
    const known = key === undefined ? undefined : postKeys.get(key)
    if (!known) return undefined
    if (now() - known.at > POST_KEY_TTL_MS) { postKeys.delete(key); return undefined }
    return { ...known.result, duplicate: true }
  }
  const rememberPostKey = (key, result) => {
    if (key === undefined) return
    postKeys.delete(key)
    postKeys.set(key, { at: now(), result })
    while (postKeys.size > MAX_POST_KEYS) postKeys.delete(postKeys.keys().next().value) // the oldest first (Map keeps insertion order)
  }

  /** A merged-PR item whose session was archived somewhere else (the sidebar menu) has nothing left to offer. */
  const settleArchived = () => {
    let archived
    try { archived = new Set((registryOf()?.archivedSessionIds ?? []).map(String)) } catch { return }
    if (!archived.size) return
    for (const item of store.snapshot().open) if ((item.type === 'pr-merged' || item.type === 'archive') && archived.has(String(item.sessionId)) && store.resolve(item.id, { kind: 'archived', by: 'elsewhere' })) log?.('service: merged-PR item ' + item.id + ' closed: its session was archived elsewhere')
  }

  /**
   * Marks resolved items whose session the host no longer lists with sessionGone (stored data, so the hub and the phone get it through the ordinary update op); the item itself stays.
   * Nothing is judged while the list is unknown, empty or older than the counter's interest time; an item is judged only GONE_GRACE_MS after it was resolved, and only when its
   * session was missing from the host's list for a whole span (a busy or half-loaded host lists a subset once). The flag is taken back at once when the session is listed again.
   * A change is written only when the flag differs, so calling this often is cheap.
   */
  const settleGone = () => {
    let known
    try { known = sessions?.knownIds?.() } catch { return }
    if (!known || known.size === 0) return
    // Set only on positive evidence of "gone" (the host's list lacked the session for a whole span, the item is past its grace time); taken back only on positive evidence
    // that the session is listed. "Not yet provable" (the span restarts after an idle gap) changes nothing, so a flag never flickers.
    const isGone = (item) => !known.has(item.sessionId) && sessions?.isUnlisted?.(item.sessionId) === true && now() - (item.resolvedAt ?? now()) >= GONE_GRACE_MS
    const next = (item) => (item.sessionGone === true ? !known.has(item.sessionId) : isGone(item)) // the flag the item should carry
    const stale = (item) => item.status === 'resolved' && typeof item.sessionId === 'string' && item.sessionId !== '' && next(item) !== (item.sessionGone === true)
    if (typeof store.count === 'function' && store.count(stale) === 0) return // the usual case: no copies of the resolved items, no write
    // Only the stale items are copied (never every resolved item); one batch per pass, capped so a huge mass change cannot burst the hub outbox (the rest follows on the next snapshot).
    const ids = typeof store.pick === 'function' ? store.pick(stale, GONE_MAX_WRITES) : store.list({ status: 'resolved' }).filter(stale).slice(0, GONE_MAX_WRITES).map((i) => i.id)
    const entries = []
    for (const id of ids) {
      const item = store.get(id)
      if (item) entries.push({ id, patch: { sessionGone: next(item) ? true : undefined } })
    }
    if (typeof store.updateMany === 'function') store.updateMany(entries) // one change, one save for the whole batch
    else for (const { id, patch } of entries) store.update(id, patch)
  }

  /** One call of the tip expander; a missing expander is no model, a throwing one a generic error (the provider's text can carry endpoints or key fragments: only the log gets a short detail). */
  async function tipCall(call, method) {
    if (typeof tipExpand?.[method] !== 'function') return { ok: false, error: 'no model available' }
    try { return await call() } catch (error) {
      log?.('service: tip action failed: ' + safeReason(error, new Set())) // the code or name only: a provider's message can carry an endpoint or a key
      return { ok: false, error: 'LLM error' }
    }
  }
  /** The tip to show (asking for a new one when it is older than its slot); undefined without a generator or a tip. Never throws. */
  const tipNow = () => { try { return tips?.current() } catch { return undefined } }

  const handoffFollow = createHandoffFollow({ serviceOf: handoffFollowOf, store, log })
  const triageReview = createTriageReview({ store, triageApi, promptSession, posting, log, onEnabled: emit })
  // The last hourly AI report for the header chip: only what the chip needs, and a failing source never breaks the snapshot.
  const aiReportPart = () => {
    try {
      const r = aiReportOf?.()
      return r ? { aiReport: { total: r.total, handled: r.handled, overruled: r.overruled, text: r.text, to: r.to } } : {}
    } catch { return {} }
  }
  // The global AI-triage switch for the header chip; absent without triage (or a rule set that has no switch).
  const triagePart = () => {
    try { const e = triageApi?.rules?.enabled?.(); return typeof e === 'boolean' ? { triage: { enabled: e } } : {} } catch { return {} }
  }
  // The survey cards for the snapshot: only when there is a record (the shape is unchanged otherwise); a failing survey never breaks the snapshot.
  const tipSurveyCards = () => { try { return (tipSurvey?.state?.() ?? []).map(surveyCard) } catch { return [] } }
  const tipSurveyPart = () => { const cards = tipSurveyCards(); return cards.length ? { tipSurvey: cards } : {} }
  const service = {
    ...triageReview,
    /** The done card's Follow handoff button: a new session resumes the latest handoff note (the source session is archived by that follow-up). */
    followHandoff: (id) => handoffFollow.follow(id),
    queueOrder: () => order,
    /** The overlay showed this item for the first time: one `shown` event with its rank (ids, type, rank only). */
    shown: (id) => (store.shown?.(String(id)) ? { ok: true } : { ok: false, error: 'not-open' }),
    /** The order switch: 'oldest' or 'tier'; anything else is bad input. A failing write keeps the choice for this run. */
    setQueueOrder(value) {
      if (value !== 'oldest' && value !== 'tier') return { ok: false, error: 'bad-input' }
      order = value
      store.setOrder?.(order)
      try { queueOrderIo?.write(JSON.stringify({ order })) } catch { /* kept in memory */ }
      emit()
      return { ok: true }
    },
    /**
     * opts.tip === true: the overlay is open, so the tip is wanted (and asked for when the list is empty); without it none is attached and none generated.
     * opts.watch (or tip): somebody looks at the session numbers (the phone, an open overlay), so they are kept fresh.
     */
    snapshot(opts) {
      settleArchived()
      if (opts?.watch || opts?.tip === true) sessions?.touch()
      try { settleGone() } catch (error) { log?.('service: session-gone pass failed: ' + safeReason(error, new Set())) } // a flag that cannot be written never breaks the snapshot
      const snap = store.snapshot({ order })
      const tip = snap.open.some((i) => i.type !== 'onhold') || opts?.tip !== true ? undefined : tipNow() // the tip exists only while nothing waits (held sessions wait for nobody): nothing is generated for a busy list
      const counts = sessions?.current()
      const running = sessions?.runningIds?.()
      const open = snap.open.map((item) => ({ ...item, title: titleFor(item), spoken: spokenFor(item, item.position), ...(archivableOf(item, running) ? { archivable: true } : {}), ...(item.type === 'permission' ? { risks: risksOf(item) } : {}) }))
      return {
        ...snap,
        queueOrder: order,
        ...(order === 'tier' ? { snapshotId: snap.snapshotId + '~tier' } : {}), // the order is part of the long-poll stamp: a switch must reach a client holding the old one
        archKey: archKeyOf(open), // part of the long-poll token: a flag that appears or goes is seen at once
        ...(counts ? { sessions: counts } : {}),
        ...(tip ? { tip } : {}),
        serverNow: now(),
        ...aiReportPart(),
        ...triagePart(),
        ...tipSurveyPart(),
        focusId,
        reading,
        ui: { seq: ui.seq, cmd: ui.cmd },
        open,
        resolved: snap.resolved.map((item) => ({ ...item, title: titleFor(item) })),
      }
    },
    /**
     * Hub mode: the open items of the hub's snapshot with the archivable flag of THIS app's own items (this app knows its running sessions and asks its PR guard); the items
     * of other apps lose any flag: this app cannot tell whether their sessions run, so their Archive button stays hidden.
     */
    markArchivable(open, ownerId) {
      const running = sessions?.runningIds?.()
      return open.map(({ archivable, ...item }) => (item.owner === ownerId && archivableOf(item, running) ? { ...item, archivable: true } : item))
    },
    /** Reads the whole message of an item aloud (not its summary). */
    read(id) {
      const item = store.get(id)
      if (!item) return { ok: false, error: 'not-found' }
      if (!speaker) return { ok: false, error: 'no-speaker' }
      const position = openNow().find((i) => i.id === id)?.position
      const result = speakAs(id, chunkForSpeech(fullTextFor(item, position)), item.status === 'open')
      if (result.ok) lastReadId = id
      return result
    },
    /**
     * The tip of the day as it is now (see tip.js). The caller decides that the list is empty: the proxy asks it for the merged list in hub mode,
     * where this app's own store may hold less than the list the desktop shows.
     */
    tip: () => tipNow(),
    /** Reads the current tip aloud (title and body) through the same speaker as read(); reading is then 'tip:<id>'. */
    readTip(id) {
      const tip = (() => { try { return tips?.peek() } catch { return undefined } })()
      if (!tip || typeof id !== 'string' || tip.id !== id) return { ok: false, error: 'not-found' }
      if (!speaker) return { ok: false, error: 'no-speaker' }
      // The title, then one chunk per sentence (an over-long sentence is still cut at spaces): the speaker plays them one after the other, so the tip is read a sentence at a time.
      const title = String(tip.title ?? '').trim()
      // Once the reader went deeper (Go deeper), the longer text is what is read, not the short body (it is the same idea, told at length); without it, the body.
      const longer = Array.isArray(tip.deeper?.paragraphs) ? tip.deeper.paragraphs.filter((p) => String(p ?? '').trim()) : []
      const texts = longer.length ? longer : [tip.body]
      const chunks = [...(title ? chunkForSpeech(/[.!?:;]$/.test(title) ? title : title + '.') : []), ...texts.flatMap((text) => tipSentences(text).flatMap((s) => chunkForSpeech(s)))]
      return speakAs(TIP_READING + tip.id, chunks, false)
    },
    /**
     * "Another tip": the reader is bored of this one. Stops the reading of the old tip, makes a new one now (a model call, or a built-in tip) and answers
     * { ok, tip } | { ok: false, error }. This app's own model, so never forwarded to the hub.
     */
    async nextTip(opts) {
      if (typeof tips?.next !== 'function') return { ok: false, error: 'no model available' }
      const topic = typeof opts?.topic === 'string' && opts.topic.trim() ? { topic: opts.topic } : undefined // the tipper cleans it
      try {
        if (isTipReading()) stopReading()
        const tip = await tips.next(topic)
        emit()
        return tip ? { ok: true, tip } : { ok: false, error: 'no model available' }
      } catch (error) {
        log?.('service: tip action failed: ' + safeReason(error, new Set())) // the code or name only
        return { ok: false, error: error?.message === 'no model available' ? 'no model available' : 'LLM error' }
      }
    },
    /** The tip as it is now, whether or not the list is empty (the tip pop-out window shows it beside the work): { ok, tip } | { ok: false, error }. */
    peekTip() {
      try { return { ok: true, tip: tips?.peek() } } catch { return { ok: true, tip: undefined } }
    },
    /** The tip as it is now, whether or not the list is empty (the tip pop-out window shows it beside the work): { ok, tip } | { ok: false, error }. */
    currentTip() {
      const tip = tipNow()
      return tip ? { ok: true, tip } : { ok: false, error: 'no model available' }
    },
    /** "Go deeper": a longer explanation of the current tip (tip-expand.js), kept on the tip: { ok, deeper } | { ok: false, error }. This app's own model, so never forwarded to the hub. */
    tipDeeper: (id) => tipCall(() => tipExpand.deeper(String(id)), 'deeper'),
    /** "Use in my code": a todo text that applies the current tip in a workspace (it only fills the New todo form): { ok, text, workspaceId, source } | { ok: false, error }. */
    tipTodo: (id, workspaceId, opts) => tipCall(() => tipExpand.draft(String(id), workspaceId, opts), 'draft'),
    /**
     * "Find places": starts a read-only survey todo in a workspace of this app (tip-survey.js): { ok, survey } | { ok: false, error } with error not-found | no-workspace | unknown-workspace |
     * todo-failed | stopped | 'no survey available'. Never throws; only a code or name is logged. This app's own workspaces and session, so never forwarded to the hub.
     */
    tipSurvey(id, workspaceId) {
      if (typeof tipSurvey?.start !== 'function') return { ok: false, error: 'no survey available' }
      try {
        const result = tipSurvey.start(String(id), workspaceId)
        if (!result?.ok) return { ok: false, error: typeof result?.error === 'string' ? result.error : 'todo-failed' }
        return { ok: true, survey: surveyCard(result.survey), ...(result.existing ? { existing: true } : {}) }
      } catch (error) {
        log?.('service: tip survey failed: ' + safeReason(error, new Set())) // the code or name only
        return { ok: false, error: 'todo-failed' }
      }
    },
    /** The surveys as the card shows them (the snapshot carries the same): { ok, surveys }. No caller in the app today (the card reads the snapshot's tipSurvey field); kept as the read API for tests and tools. */
    tipSurveyState: () => ({ ok: true, surveys: tipSurveyCards() }),
    /** Stops the survey poll for good (the plugin is stopping); a start after it is refused with 'stopped'. */
    stopTipSurvey() { try { tipSurvey?.stop?.() } catch { /* nothing to stop */ } },
    /** Ends the reading of the tip (not of an item): the hub list stopped being empty, so the tip is gone from the screen. */
    stopTip() {
      if (!isTipReading()) return { ok: true, stopped: false }
      stopReading()
      emit()
      return { ok: true, stopped: true }
    },
    /** What is being read aloud now (an item id, or 'tip:<id>'), for the hub view that cannot see this app's own reading. */
    readingId: () => reading,
    /** This app's session numbers { working, open } for the hub agent; undefined while unknown. */
    sessionCounts: () => sessions?.current(),
    /** Somebody looks at the session numbers (the hub says so): keep them fresh for the next minute. */
    watchSessions: () => sessions?.touch(),
    /** Asks the counter for fresh numbers (a timer calls it; the counter caches for 2 s and tells the listeners of a change). */
    refreshSessions: () => sessions?.refresh() ?? Promise.resolve(),
    /**
     * A pull request was merged: one item per session that worked on it ("PR n" sessions), offering to archive that
     * session. `followUps` are the "after PR n" sessions that were told to start (shown on the card). Once per session and PR.
     * info: { prId, prSessions: [{ id, title }], followUps: [{ id, title }] }.
     */
    notifyPrMerged(info) {
      const prId = String(info?.prId ?? '')
      if (!/^\d+$/.test(prId)) return { ok: false, error: 'bad-input', added: 0 }
      const listOf = (value) => (Array.isArray(value) ? value : []).filter((s) => typeof s?.id === 'string' && s.id).map((s) => ({ id: s.id, title: typeof s.title === 'string' ? s.title : '' }))
      const followUps = listOf(info.followUps)
      let added = 0
      for (const session of listOf(info.prSessions)) {
        const duplicate = store.list().some((i) => i.type === 'pr-merged' && i.sessionId === session.id && i.payload?.prId === prId)
        if (duplicate) continue
        store.add({ type: 'pr-merged', sessionId: session.id, sessionTitle: session.title, payload: { prId, followUps } })
        added++
      }
      return { ok: true, added }
    },
    /**
     * A session asks the user to archive it (it printed an ARCHIVE-OFFER marker or the user typed /archive-offer in it): one open "archive" item per session, whose
     * card has the Archive session button (desktop and phone). Nothing is archived before the user presses it. info: { sessionId, sessionTitle?, workspace?, reason? }.
     * Async: refused with pr-open (no card) while the session polls a PR that is still open.
     */
    async offerArchive(info) {
      const sessionId = typeof info?.sessionId === 'string' ? info.sessionId : ''
      if (!sessionId) return { ok: false, error: 'bad-input' }
      const refusal = await prOpenRefusal(sessionId)
      if (refusal) return refusal
      const reason = typeof info.reason === 'string' ? info.reason.replace(/\s+/g, ' ').trim().slice(0, 200) : ''
      const open = store.snapshot().open.find((i) => i.type === 'archive' && i.sessionId === sessionId)
      if (open) {
        if (reason && open.payload?.reason !== reason) store.update(open.id, { payload: { ...open.payload, reason } })
        return { ok: true, id: open.id, updated: true }
      }
      const item = store.add({ type: 'archive', sessionId, sessionTitle: typeof info.sessionTitle === 'string' ? info.sessionTitle : '', ...(typeof info.workspace === 'string' && info.workspace ? { workspace: info.workspace } : {}), payload: { ...(reason ? { reason } : {}) } })
      return { ok: true, id: item.id }
    },
    /**
     * dsh-dreaming proposes memory changes and asks here: one sessionless "dream" card with a short summary, the report path and the change list (the full diff stays in the report).
     * It has its own count and tab and is never part of the waiting total. info: { summary, reportPath, changes: [{ op, file, title }] }.
     */
    offerDream(info) {
      const summary = dreamText(info?.summary, 300)
      const reportPath = dreamText(info?.reportPath, 500)
      if (!summary || !reportPath) return { ok: false, error: 'bad-input' }
      const changes = (Array.isArray(info.changes) ? info.changes : []).slice(0, DREAM_MAX_CHANGES).map((c) => ({ op: dreamText(c?.op, 10), file: dreamText(c?.file, 120), title: dreamText(c?.title, 120) }))
      const item = store.add({ type: 'dream', payload: { summary, reportPath, changes } })
      return { ok: true, id: item.id }
    },
    /** Resolves to 'apply' or 'reject' when the user decides on the card; 'gone' when the card is closed another way, was never open, or `signal` aborts (the card is then closed as cancelled). */
    dreamDecision(id, { signal } = {}) {
      const item = openItem(id)
      if (!item || item.type !== 'dream' || dreamWaiters.has(id)) return Promise.resolve('gone') // a second waiter must not replace (and strand) the first
      return new Promise((resolve) => {
        const settle = (decision) => {
          if (!dreamWaiters.delete(id)) return
          signal?.removeEventListener('abort', onAbort)
          resolve(decision)
        }
        const onAbort = () => { settle('gone'); store.resolve(id, { kind: 'cancelled', by: 'dream' }) }
        dreamWaiters.set(id, settle)
        if (signal?.aborted) onAbort()
        else signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
    /** The card's Apply / Reject: settles the waiting dream first, then closes the card. */
    decideDream(id, decision) {
      if (decision !== 'apply' && decision !== 'reject') return { ok: false, error: 'bad-decision' }
      const item = openItem(id)
      if (!item) return { ok: false, error: 'not-open' }
      if (item.type !== 'dream') return { ok: false, error: 'not-dream' }
      // No /dream waits for this card (the app restarted or the plugin reloaded): nothing can be applied, so the card is closed instead of recorded as applied.
      if (!dreamWaiters.has(id)) { store.resolve(id, { kind: 'cancelled', by: 'dream-orphan' }); return { ok: false, error: 'not-waiting' } }
      dreamWaiters.get(id)(decision)
      return store.resolve(id, { kind: decision === 'apply' ? 'dream-applied' : 'dream-rejected', by: 'card' }) ? { ok: true } : { ok: false, error: 'not-open' }
    },
    /** Archives the session of a merged-PR or archive-offer item (the card's button), then closes the item. Running work of that session is stopped. */
    async archive(id) {
      const item = openItem(id)
      if (!item) return { ok: false, error: 'not-open' }
      if (item.type !== 'pr-merged' && item.type !== 'archive') return { ok: false, error: 'not-pr-merged' }
      const registry = registryOf()
      if (typeof registry?.archiveSession !== 'function') return { ok: false, error: 'no-registry' }
      const refusal = await prOpenRefusal(item.sessionId)
      if (refusal) return refusal
      try {
        await registry.archiveSession(item.sessionId, { stopActivity: true })
      } catch (error) {
        if (error?.name === 'WorkspaceUnknownSessionError') { store.resolve(id, { kind: 'session-ended' }); log?.('service: item ' + id + ' closed as session-ended: DSH does not know its session (archive)'); return { ok: false, error: 'no-session' } }
        return { ok: false, error: String(error?.message ?? error) }
      }
      store.resolve(id, { kind: 'archived', by: 'card' })
      return { ok: true }
    },
    /** Archives the session of ANY item that has one (open or resolved; the chat view's Archive button) and closes that session's open cards (see archiveSessionAndCards). */
    async archiveSession(id) {
      const item = store.get(id)
      if (!item) return { ok: false, error: 'not-found' }
      if (item.type === 'todo' || typeof item.sessionId !== 'string' || item.sessionId === '') return { ok: false, error: 'not-a-session' }
      return archiveSessionAndCards(item.sessionId)
    },
    /**
     * Archives a session by its session id (the PR Follow approval archive) and closes its open cards, like the Archive button. Answers { ok, error? }.
     * Security: it takes ANY session id without a queue item to check it against, so it is not reachable from the router or the hub and must stay off the route table.
     */
    async archiveSessionById(sessionId, { stopActivity = true } = {}) {
      if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, error: 'not-a-session' }
      return archiveSessionAndCards(sessionId, { strict: true, stopActivity: stopActivity !== false })
    },
    /**
     * Resumes a paused session: prompts the session itself (the same call a reply uses) with the standard resume prompt, queued, then
     * closes the item. The session stays out of the list until its log is written again.
     */
    async resumePaused(id) {
      const item = openItem(id)
      if (!item || resuming.has(id)) return { ok: false, error: 'not-open' }
      if (item.type !== 'paused') return { ok: false, error: 'not-paused' }
      if (isLimitSignin(item)) return { ok: false, error: 'not-a-session' } // the pinned sign-in card is not a session
      const controller = controllerOf()
      if (!controller?.prompt) return { ok: false, error: 'no-controller' }
      resuming.add(id)
      try {
        const request = { requestId: 'resume-' + uuid(), sessionId: item.sessionId, mode: 'queue', content: [{ type: 'text', text: RESUME_PROMPT }] }
        await controller.prompt(request, AbortSignal.timeout(PROMPT_TIMEOUT_MS)) // the Remote method requires a caller signal
      } catch (error) {
        // DSH no longer has the session (deleted): nothing to resume.
        if (error?.code === 'session/not-found') { store.resolve(id, { kind: 'session-ended' }); log?.('service: item ' + id + ' closed as session-ended: DSH no longer has its session (resume)'); return { ok: false, error: 'session-gone' } }
        return { ok: false, error: String(error?.message ?? error) }
      } finally { resuming.delete(id) }
      paused?.markHandled(item)
      store.resolve(id, { kind: 'resumed', by: 'card' })
      return { ok: true }
    },
    // The session-limit sign-in (limit-signin.js). The code is passed straight on: it is never stored, logged or put in a result.
    // An app with no open pinned card of its own (hub mode: another app owns it) cannot show the run (no code box, no Cancel), so it does not start one.
    limitSignInStart: async (input) => {
      if (!limitSignIn) return NO_LIMIT_SIGNIN
      if (!store.list({ status: 'open' }).some(isLimitSignin)) return { ok: false, error: 'no-limit-card' }
      return limitSignIn.start({ email: input?.email })
    },
    limitSignInCode: async (input) => (limitSignIn ? limitSignIn.code(input?.code) : NO_LIMIT_SIGNIN),
    limitSignInCancel: async () => (limitSignIn ? limitSignIn.cancel() : NO_LIMIT_SIGNIN),
    /**
     * Resume all of the pinned limit card: only the open paused items stopped by the usage limit (kind 'limit'; not restart items, not the pinned item),
     * RESUME_CONCURRENCY at a time, each through resumePaused (RESUME_PROMPT). -> { ok: true, resumed, failed }
     * opts.ids (local calls only, never from a route): only these item ids (the account watch frees some stops, not all of them).
     */
    limitResume(opts) {
      if (limitSignIn?.state?.().running) return Promise.resolve({ ok: false, error: 'sign-in-running' }) // the login is being changed: sessions would fail again
      const only = Array.isArray(opts?.ids) ? new Set(opts.ids) : undefined
      // A second click shares the run in flight; a run limited to some ids is not the answer to a call for all, or for other ids: that one waits and then looks again.
      if (limitResumeRun) return !only && !limitResumeScoped ? limitResumeRun : limitResumeRun.then(() => service.limitResume(opts))
      limitResumeScoped = only !== undefined
      const ids = store.list({ status: 'open' }).filter((i) => i.type === 'paused' && !isLimitSignin(i) && Array.isArray(i.payload?.kinds) && i.payload.kinds.includes('limit') && (!only || only.has(i.id))).map((i) => i.id)
      let resumed = 0; let failed = 0; let next = 0
      const worker = async () => {
        while (next < ids.length) {
          const id = ids[next++]
          let r
          try { r = await service.resumePaused(id) } catch { r = { ok: false } }
          if (r?.ok) resumed++; else failed++
        }
      }
      limitResumeRun = Promise.all(Array.from({ length: Math.min(RESUME_CONCURRENCY, ids.length) }, worker))
        .then(() => ({ ok: true, resumed, failed }))
        .finally(() => { limitResumeRun = undefined })
      return limitResumeRun
    },
    /**
     * The running top-level sessions of THIS app (Resume all polls it to give a place back when a resumed session stopped without a visible item).
     * instanceId (hub mode) says which app answered: a session of another app is never in the list. -> { ok: true, ids, instanceId? } | { ok: false, error }
     * Single flight: callers share the call in flight and an answer that completed less than RUNNING_SHARE_MS ago (a clock that stepped back expires it), so many polls
     * cost one controller list; a failure is not kept, and a list that never answers fails after RUNNING_LIST_LIMIT_MS instead of holding every caller.
     * The controller's own error text stays in the log: the client only gets 'list-failed'.
     */
    async runningSessions() {
      const controller = controllerOf()
      if (typeof controller?.list !== 'function') return { ok: false, error: 'no-controller' }
      const age = runningCall?.done ? now() - runningCall.doneAt : 0
      if (runningCall && (!runningCall.done || (age >= 0 && age < RUNNING_SHARE_MS))) return runningCall.promise
      const call = { done: false, doneAt: 0, promise: undefined }
      call.promise = (async () => {
        let timer
        const limit = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('list timed out')), RUNNING_LIST_LIMIT_MS) })
        try {
          const ids = (await Promise.race([listRunningSessions(controller, RUNNING_POLL_LIST_MS), limit])).map((i) => String(i.sessionId))
          return { ok: true, ids, ...(instanceId ? { instanceId } : {}) }
        } catch (error) {
          log?.('service: listing the running sessions failed: ' + String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 200))
          return { ok: false, error: 'list-failed' }
        } finally { clearTimeout(timer) }
      })().then((r) => { call.done = true; call.doneAt = now(); if (!r.ok && runningCall === call) runningCall = undefined; return r })
      runningCall = call
      return call.promise
    },
    /** Dismisses a paused session: it stays out of the list until its log is written again. */
    dismissPaused(id) {
      const item = openItem(id)
      if (!item) return { ok: false, error: 'not-open' }
      if (item.type !== 'paused') return { ok: false, error: 'not-paused' }
      if (isLimitSignin(item) && limitSignIn?.state?.().running) return { ok: false, error: 'sign-in-running' } // hiding the card would strand the run (no code box, no Cancel)
      paused?.markHandled(item)
      store.resolve(id, { kind: 'dismissed', by: 'card' })
      return { ok: true }
    },
    /**
     * Moves a Done or Paused card to the on-hold queue (onhold.js): the card closes as held, a paused one is marked handled so the scan does not bring it back,
     * and an onhold item opens for its session with the reason. -> { ok: true, id } | { ok: false, error }.
     */
    async holdItem(id, { reason } = {}) {
      if (!onHold) return { ok: false, error: 'no-onhold' }
      const item = openItem(id)
      if (!item) return { ok: false, error: 'not-open' }
      if ((item.type !== 'completed' && item.type !== 'paused') || isLimitSignin(item)) return { ok: false, error: 'not-holdable' }
      const held = await onHold.hold({ sessionId: item.sessionId, sessionTitle: item.sessionTitle, workspace: item.workspace, reason })
      if (!held.ok) return held
      if (item.type === 'paused') paused?.markHandled(item)
      store.resolve(id, { kind: 'held', by: 'card' })
      return { ok: true, id: held.id }
    },
    /** Takes a session off hold without prompting it. */
    releaseHold: (id) => (onHold ? onHold.release(String(id)) : { ok: false, error: 'no-onhold' }),
    /** Takes a session off hold and prompts it to continue. */
    continueHold: async (id) => (onHold ? onHold.continueNow(String(id)) : { ok: false, error: 'no-onhold' }),
    /** Looks for sessions cut off by a restart now (the agent also does at startup): { ok, added, updated, resolved, total }. */
    scanPaused: async (opts) => (paused ? paused.scan(opts) : { ok: false, error: 'no-scanner' }),
    /** Todo (the TODO function): addTodo(text, { workspaceId?, sparc?, followUp?, sessions?, mode? ('queue'|'steer'), excludeSessionIds?, source? ({ sessionId, title }) — these three are for trusted plugins only, never from a browser/phone body (follow-up-shared.js stripLinkOptions) }) -> { ok, id, state }; confirmTodo(id, { workspaceId?, sessionId? }) also retries a failed one; cancelTodo(id). Background work: todoIdle(). followUp (words) makes it a message for an existing session; sessions (the hub's union) are its candidates. */
    addTodo: (text, opts) => todos.add(text, opts),
    modelEfforts: () => todos.efforts(),
    /** One pasted image of the new-todo form (raw bytes): { ok, id, mediaType, bytes } | { ok: false, error }. Local files: never forwarded to the hub. */
    saveTodoImage: (bytes) => (todoImages ? todoImages.save(bytes) : { ok: false, error: 'bad-image' }),
    confirmTodo: (id, opts) => todos.confirm(String(id), opts),
    cancelTodo: (id) => todos.cancel(String(id)),
    todoIdle: () => todos.idle(),
    /** The candidates of a follow-up todo from this app: [{ sessionId, title, workspaceId?, workspaceTitle?, updatedAt?, running?, snippet? }], newest first; [] on any failure. */
    followUpSessions,
    /** The PR chase tab (pr-chase-run.js), present only when the feature is on: prChaseScan() -> { ok, scannedAt, rows } | { ok: false, error }; prChaseAct(actions) -> { ok, results } | { ok: false, error }. This app's own PAT and scripts, so never forwarded to the hub. */
    ...(prChase ? { prChaseScan: () => prChase.scan(), prChaseAct: (actions) => prChase.act(actions), prChaseStart: (actions) => prChase.start(actions), prChaseProgress: () => prChase.progress() } : {}),
    /** The PR Follow tab (pr-follow-run.js), present only when the feature is on: prFollowScan() -> { ok, scannedAt, rows, archived? } | { ok: false, error }; prFollowRereview(prId) -> { ok, result, detail? } | { ok: false, error }. This app's own PAT and scripts, so never forwarded to the hub. */
    ...(prFollow ? { prFollowScan: () => prFollow.scan(), prFollowRereview: (prId) => prFollow.rereview(prId) } : {}),
    /** The "Tune prompt" button: the text rewritten with the prompt-tune rules, { ok, text } | { ok: false, error }. Adds nothing to the list; this app's own model, so never forwarded to the hub. */
    async tuneTodo(text) {
      const body = typeof text === 'string' ? text.trim() : ''
      if (!body) return { ok: false, error: 'empty' }
      if (body.length > MAX_TODO) return { ok: false, error: 'too-long' }
      if (typeof tuner?.tune !== 'function') return { ok: false, error: 'no model available' }
      if (tuning) return { ok: false, error: 'busy' }
      tuning = true
      try { return await tuner.tune(body) } catch (error) {
        // Security: the provider's message can carry endpoints or key fragments; the client gets a generic text, the detail only the log.
        log?.('service: tune failed: ' + String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 300))
        return { ok: false, error: 'LLM error' }
      } finally { tuning = false }
    },
    /**
     * The phone's dictation cleanup (Haiku): { ok, text } | { ok: false, error }. Adds nothing to the list; the text is never logged and a provider message never reaches the caller.
     * One paid model call at a time per service, newest wins: a new call aborts the one in flight (it answers 'superseded', which the phone keeps silent) instead of being
     * turned away, because the older dictation is usually already abandoned by the phone. `signal` (the caller went away, e.g. the standalone route's request closed) cuts the call too.
     * Through the hub nothing reaches this signal: the hub does not forward a phone's cancel, and the app's command lane (agent/client.js) runs the cleanups one after the other.
     */
    async dictationClean(text, { lang, signal } = {}) {
      const body = typeof text === 'string' ? text.trim() : ''
      if (!body) return { ok: false, error: 'empty' }
      if (body.length > MAX_DICTATION) return { ok: false, error: 'too-long' }
      if (typeof cleaner?.clean !== 'function') return { ok: false, error: 'no model available' }
      if (signal?.aborted) return { ok: false, error: 'cancelled' }
      if (cleanCall) { cleanCall.superseded = true; cleanCall.ac.abort() }
      const mine = { ac: new AbortController(), superseded: false }
      cleanCall = mine
      const onCallerGone = () => mine.ac.abort()
      signal?.addEventListener('abort', onCallerGone, { once: true })
      try {
        const result = await cleaner.clean(body, { lang: typeof lang === 'string' ? lang : undefined, signal: mine.ac.signal })
        return mine.superseded ? { ok: false, error: 'superseded' } : result
      } catch (error) {
        if (mine.superseded) return { ok: false, error: 'superseded' }
        // Security: the provider's message can echo the dictated text, so only the error's code or name is logged.
        log?.('service: dictation-clean failed: ' + codeOf(error, true)) // strict: a thrown string could be the dictated text
        return { ok: false, error: 'LLM error' }
      } finally {
        signal?.removeEventListener('abort', onCallerGone)
        if (cleanCall === mine) cleanCall = undefined // a newer call owns the slot by now: leave it
      }
    },
    workspaces: () => todos.workspaces(),
    /** Open items only: how many wait in total and per type. */
    count() {
      const byType = Object.fromEntries(TYPES.map((t) => [t, 0]))
      const all = store.snapshot().open
      for (const item of all) if (item.type in byType && needsUser(item)) byType[item.type]++
      byType.paused = all.filter((i) => i.type === 'paused' && !isLimitSignin(i)).length // stopped sessions only; the pinned sign-in card counts as waiting
      byType.onhold = all.filter((i) => i.type === 'onhold').length
      byType.dream = all.filter((i) => i.type === 'dream').length // its own tab, never part of the waiting total
      return { total: all.filter(needsUser).length, byType }
    },
    /** The follow-up cards a session created by a link, with their states (todo-states.js). */
    todoStates: (opts) => todoStatesOf(store.snapshot(), opts),
    /** Capabilities a trusted plugin can check: an older queue lacks this and would ignore addTodo's requireConfirm. */
    supports: { requireConfirm: true, offerArchive: true, dream: true },
    /** The shared archiveOfferCommands switch (marker, command and the session-link tool archive_self): false when the user turned archive offers off. */
    archiveOfferEnabled: () => archiveOfferEnabled() !== false,
    /** The oldest open item (position 1), or undefined. */
    first: () => openNow()[0],
    /** Reads the open item at a 1-based queue position (what the card's play button reads) and focuses it. */
    readPosition(n) {
      const open = openNow()
      if (!open.length) return { ok: false, error: 'empty' }
      if (!Number.isInteger(n) || n < 1 || n > open.length) return { ok: false, error: 'no-item' }
      const { id } = open[n - 1]
      this.setFocus(id)
      const result = this.read(id)
      return result.ok ? { ok: true, id } : result
    },
    /** Reads the last item read once more, while it is still waiting. */
    again() {
      if (lastReadId === undefined || !openItem(lastReadId)) return { ok: false, error: 'nothing-read' }
      const id = lastReadId
      const result = this.read(id)
      return result.ok ? { ok: true, id } : result
    },
    /**
     * Reads the open item after the one read last, in the current order (the first item when nothing was read or that
     * item has left the list). Past the end: { ok:false, error:'no-item', n } where n is the missing position.
     */
    next() {
      const open = openNow()
      if (!open.length) return { ok: false, error: 'empty' }
      const n = (lastReadId === undefined ? -1 : open.findIndex((i) => i.id === lastReadId)) + 2
      const result = this.readPosition(n)
      return !result.ok && result.error === 'no-item' ? { ...result, n } : result
    },
    /** The session of the first open item and that item's card title, for "open the first item's session". */
    openTarget() {
      const item = openNow()[0]
      return item ? { sessionId: item.sessionId, title: titleFor(item) } : undefined
    },
    /** Asks every open browser to show or hide the overlay; each applies a given seq once. */
    uiCommand(cmd) {
      if (cmd !== 'show' && cmd !== 'hide') return { ok: false, error: 'bad-command' }
      ui.cmd = cmd
      ui.seq++
      emit()
      return { ok: true, seq: ui.seq }
    },
    /** The show/hide state this service reads and writes (a second view of the same app shares it). */
    uiState: () => ui,
    stop() {
      const was = reading
      stopReading()
      if (was !== undefined) emit()
      return { ok: true }
    },
    /** A misclicked Reviewed, a result replaced by a newer one, or one hidden as needing no action (or trimmed by the per-session cap) goes back into the queue. */
    reopen(id) {
      const item = store.get(id)
      if (!item) return { ok: false, error: 'not-found' }
      const kind = item.resolution?.kind
      // An AI-resolved done card or paused session may come back; a question or permission was already answered for real, so it may not.
      const aiBack = kind === 'ai-resolved' && (item.type === 'completed' || item.type === 'paused')
      // An archive-ask or PR-merged card taken off with Reviewed / Keep session (also by a phone swipe) can be taken back too.
      const humanBack = (item.type === 'completed' && (kind === 'reviewed' || kind === 'superseded' || kind === 'no-action' || kind === 'trimmed'))
        || ((item.type === 'archive' || item.type === 'pr-merged') && kind === 'reviewed')
      if (item.status !== 'resolved' || !(aiBack || humanBack)) return { ok: false, error: 'not-reopenable' }
      // A new archive-ask / PR-merged offer for the same session (and, for PR merged, the same PR) may have been raised since: no second open card of the kind.
      if (item.type === 'archive' || item.type === 'pr-merged') {
        const duplicateOpen = openOfSession(store, item.sessionId).some((i) => i.id !== id && i.type === item.type && (item.type === 'archive' || String(i.payload?.prId ?? '') === String(item.payload?.prId ?? '')))
        if (duplicateOpen) return { ok: false, error: 'not-reopenable' }
      }
      return store.reopen(id) ? { ok: true } : { ok: false, error: 'not-reopenable' }
    },
    /** Approve this request and every identical open one of the same session; never a risky one. */
    approveSimilar(id, opts = {}) {
      if (opts.via === 'phone' && opts.confirmed !== true) return { ok: false, error: 'needs-confirm' }
      const item = store.get(id)
      if (!item || item.status !== 'open') return { ok: false, error: 'not-open' }
      if (item.type !== 'permission') return { ok: false, error: 'not-permission' }
      if (risksOf(item).length) return { ok: false, error: 'risky' }
      const key = (i) => [i.sessionId, i.payload?.toolName, i.payload?.detail ?? i.payload?.summary].join('\u0000')
      const same = store.snapshot().open.filter((i) => i.type === 'permission' && key(i) === key(item))
      let count = 0
      for (const i of same) if (capture.decidePermission(i.id, 'approve').ok) count++
      return count ? { ok: true, count } : { ok: false, error: 'not-pending' }
    },
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    /** Woken when this app's session numbers change (and nothing else): for a long poll that serves them (standalone), not for one that serves the hub's sum. */
    onSessionsChange(listener) { sessionListeners.add(listener); return () => { sessionListeners.delete(listener) } },
    answer: (id, answers) => capture.answerQuestion(id, answers),
    lateAnswer: (id, answers) => capture.lateAnswerQuestion(id, answers),
    /**
     * Approve a pending request. From the phone (opts.via === 'phone') the page must say that its confirm sheet was accepted
     * (confirmed) and, for a risky request, that the press-and-hold was completed (held). Same login as the desktop, so this is a
     * guard against a wrong tap or a stale client, not a second security boundary.
     */
    approve(id, opts = {}) {
      if (opts.via === 'phone') {
        const item = openItem(id)
        if (item?.type === 'permission') {
          if (opts.confirmed !== true) return { ok: false, error: 'needs-confirm' }
          if (risksOf(item).length && opts.held !== true) return { ok: false, error: 'needs-hold' }
        }
      }
      return capture.decidePermission(id, 'approve')
    },
    deny: (id) => capture.decidePermission(id, 'deny'),
    markReviewed(id) {
      const item = openItem(id)
      if (!item) return { ok: false, error: 'not-open' }
      if (item.type !== 'completed' && item.type !== 'pr-merged' && item.type !== 'archive' && item.type !== 'pr-status') return { ok: false, error: 'not-completed' }
      return store.resolve(id, { kind: 'reviewed', by: 'card' }) ? { ok: true } : { ok: false, error: 'not-open' }
    },
    async reply(id, text, { images } = {}) {
      const item = openItem(id)
      if (!item) return { ok: false, error: 'not-open' }
      if (item.type !== 'completed') return { ok: false, error: 'not-completed' }
      const refused = await promptSession(item, text, images)
      if (refused) return refused
      store.resolve(id, { kind: 'replied', by: 'card' })
      return { ok: true }
    },
    /**
     * The chat view of the phone: the last text messages of the session of any item that has one (open or resolved, never a todo), read
     * from the session log. { before, limit } page back (see thread.js). -> { ok, sessionId, title, messages, hasMore, cursor? } or { ok: false, error }.
     * after (a message id, the newest page only, i.e. no before): when the newest message of the log IS that id the answer is { ok: true, unchanged: true } and no
     * page is sent (the phone polls every few seconds; a log that grew or no longer has that message gets the page). The text of a logged message never changes.
     * sessionId is only given by a command of the hub (agent/executor.js): an ownerless open item is read by the coordinator, whose store does not
     * hold it, so the hub names the session (the hub has already refused a todo, hub/routing.js). It is used only when this store has no such item
     * (an empty title then) and only when it is a valid session id (thread.js isSessionId); server.js never passes it on.
     */
    async thread(id, { before, limit, after, sessionId } = {}) {
      const item = store.get(id) ?? (isSessionId(sessionId) ? { sessionId } : undefined)
      if (!item) return { ok: false, error: 'not-found' }
      if (!hasSession(item)) return { ok: false, error: 'no-session' }
      if (typeof threadOf !== 'function') return { ok: false, error: 'no-reader' }
      let read
      try { read = await threadOf({ sessionId: item.sessionId, before, limit }) } catch (error) {
        log?.('thread: ' + String(error?.code ?? error?.name ?? 'error').slice(0, 40)) // the code only: an error message can carry a path or content
        return { ok: false, error: 'unreadable' }
      }
      if (!read?.ok) return { ok: false, error: read?.error ?? 'unreadable' }
      if (!Number.isFinite(before) && Number.isInteger(after) && after >= 0 && read.messages.at(-1)?.id === after) return { ok: true, unchanged: true } // the phone already shows the newest message
      return { ok: true, sessionId: item.sessionId, title: item.sessionTitle ?? '', messages: read.messages, hasMore: read.hasMore, ...(read.cursor === undefined ? {} : { cursor: read.cursor }) }
    },
    /**
     * A follow-up typed into the chat view: queued as a prompt of the item's session like a reply (same limits). An open completed item is
     * resolved as replied, exactly as by reply; any other item (another type, or already resolved) keeps its state. Whatever the item, a session
     * takes one post at a time: while one is on its way another post for the same session id is busy (released when it settles). A paused item
     * takes none: resuming it is done at the PC (resumePaused), whose guard, markHandled and resolve a plain prompt would skip.
     * key (the phone's idempotency key, post-key.js; an invalid one is ignored): a repeat of a key whose first attempt was ACCEPTED is answered
     * { ok: true, duplicate: true } without prompting again, so a retry after a lost answer does not send the message twice. Failed attempts are
     * not remembered; the last 200 keys of the last 10 minutes are kept in memory.
     */
    async post(id, text, { key } = {}) {
      const item = store.get(id)
      if (!item) return { ok: false, error: 'not-found' }
      if (!hasSession(item)) return { ok: false, error: 'not-a-session' }
      if (item.type === 'paused') return { ok: false, error: 'paused' }
      if (item.type === 'onhold' && item.status === 'open') return { ok: false, error: 'onhold' } // Continue (or Release) it first: a plain prompt would leave the hold open
      const idem = postKeyOf(key)
      const repeat = seenPostKey(idem)
      if (repeat) return repeat
      if (posting.has(item.sessionId)) return { ok: false, error: 'busy' }
      posting.add(item.sessionId)
      try {
        const refused = await promptSession(item, text)
        if (refused) return refused
        if (openItem(id)?.type === 'completed') store.resolve(id, { kind: 'replied', by: 'card' })
        rememberPostKey(idem, { ok: true })
        return { ok: true }
      } finally { posting.delete(item.sessionId) }
    },
    getFocus: () => focusId,
    setFocus(id) {
      if (id !== undefined && !openItem(id)) return false
      if (focusId === id) return true
      focusId = id
      emit()
      return true
    },
  }
  return service
}
