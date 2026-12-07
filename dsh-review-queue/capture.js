/**
 * Feeds the review queue from DSH events: open questions (user-questions/request), permission requests
 * (approval/request) and finished turns (agent/turn-stopping). Question and permission handlers race the normal
 * on-screen answerer exactly like voice approval does: whichever answers first wins, the other is ignored.
 * Nothing here may break the host: every handler falls through to next() when anything goes wrong.
 */
import { recommendedOf, cleanText } from './speech.js'
import { expireDetachedQuestions, openOfSession } from './detached-expiry.js'
import { fallbackSummary } from './summary.js'
import { toolDetail, hasExtraToolArgs } from './risk.js'
import { isPendingResult, replyAnswers, isHumanMessage } from './signals.js'
import { MAY_HAVE_BEEN_SENT } from './follow-up-shared.js'
import { parseArchiveCommand, withoutReminders } from './archive-offer.js'
import { DEFAULT_AUTO_ANSWER_LEAD_MS, autoAnswerText, recommendedAnswers, shownLabel } from './autoanswer.js'
import { handoffFollowable } from './handoff-follow.js'
const handoffFollowableText = (reply) => handoffFollowable({ type: 'completed', status: 'open', sessionId: 'x', payload: { reply } })

const TOOL_ARG_KEYS = ['command', 'file_path', 'path', 'url', 'pattern', 'query']
const MAX_NOTES = 200
const MAX_SEEN = 500
/** The most open done cards one session keeps: a session that never gets a human message (schedule ticks, goal rounds) would pile them up. */
export const DEFAULT_KEEP_DONE = 20
/**
 * A done card younger than this is never closed by a message the user typed in its session. Such a message was queued while the turn was
 * still running (typed before the card existed) and reaches the session right after the turn ends, so it cannot be a reply to the card; the
 * user has not had time to read it. Without this the card (often a question in its last paragraph) vanished seconds after it appeared.
 */
export const DEFAULT_REPLY_GRACE_MS = 30_000
/** How long a disposed session's done / on-hold / archive / todo cards stay open before they close as session-ended (a DSH shutdown disposes every agent; the process normally exits within this time). */
export const DEFAULT_DISPOSE_GRACE_MS = 30_000

/** One short line saying what a tool call will do: "shell: git push", "write: D:/a.md", or just the tool name. */
export function summarizeTool(name, args) {
  const label = cleanText(String(name ?? ''), { maxChars: 60 })
  for (const key of TOOL_ARG_KEYS) {
    const value = args?.[key]
    if (typeof value === 'string' && value.trim()) return label + ': ' + cleanText(value, { maxChars: 200 })
  }
  return label
}

const textOf = (content) => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('')
}

/** The request that started a finished turn is kept (capped) as context for its title. */
const MAX_REQUEST = 2000

/** How many chat messages before a finished turn go to the summarizer as context (config summaryContextMessages; 0 = none). */
export const DEFAULT_SUMMARY_CONTEXT = 5
/** One earlier message is cut to this many characters (the summarizer caps again). */
const MAX_HISTORY_MESSAGE = 3000

/**
 * The last `count` chat messages (what the user typed and what the assistant wrote, oldest first) before the finished turn's request and
 * final reply, which are named in `skip`. Tool calls and results, injected context (hooks, goal rounds, plugin prompts) and system reminders
 * are not chat. Walks from the end and stops at `count`, so a long session costs only the messages it reads.
 */
function historyOf(messages, end, count) {
  const out = []
  for (let i = end - 1; i >= 0 && out.length < count; i--) {
    const m = messages[i]
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue
    if (m.role === 'user' && !isHumanMessage(m)) continue
    let text = textOf(m.content)
    if (m.role === 'user' && text.includes('<system-reminder>')) text = withoutReminders(text)
    text = text.trim()
    if (!text) continue
    out.unshift({ role: m.role, text: text.length > MAX_HISTORY_MESSAGE ? text.slice(0, 1000) + ' ... ' + text.slice(-(MAX_HISTORY_MESSAGE - 1000)) : text })
  }
  return out
}

/**
 * How long DSH waits for an answer when the model passes no timeout: the ask_user_question row's configured timeout (tool-ask-user
 * Config.timeout, 120 s unless changed). The tool's config is not exposed to other plugins, so this default is only a guess that the
 * installCapture option defaultWindowMs (config questionWindowSeconds) overrides for the auto-answer timer; classifyClose uses it
 * to recognise a timeout after the fact. It never sets an item's expiry.
 */
const DEFAULT_ASK_WINDOW_MS = 120_000
const WINDOW_SLACK_BEFORE_MS = 3_000
const WINDOW_SLACK_AFTER_MS = 5_000
const SYSTEM_CODE = /^(E[A-Z0-9]+|UND_ERR_\w+)$/ // ETIMEDOUT and friends: a network timeout is not the question's timeout
const PAIR_WINDOW_MS = 10 * 60 * 1000
const RESTART_PROMPT_TIMEOUT_MS = 30_000
const MAX_ANSWER_CHARS = 2000

/** The message that carries the user's card answer into the session after a restart (question and answer text are cleaned and capped). */
function restartedAnswerText(questions, answers) {
  const lines = questions.map((q) => {
    const a = answers.find((x) => x.id === q.id)
    const parts = [...(a?.selected ?? []).map((s) => cleanText(s, { maxChars: 200 })), ...(a?.custom ? [cleanText(a.custom, { maxChars: MAX_ANSWER_CHARS })] : [])]
    return '- "' + cleanText(q.question, { maxChars: 200 }) + '": ' + parts.join('; ')
  })
  return 'My answer to your earlier question (DSH was restarted before I could answer it):\n' + lines.join('\n')
}

/** A value for a one-line log entry: whitespace collapsed, capped. */
const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').slice(0, 120)

const stringOf = (value) => (typeof value === 'string' ? value : undefined)
const codeOf = (e) => stringOf(e?.code)
const messageOf = (e) => stringOf(e?.message) ?? stringOf(e) ?? ''
/** The error and its cause chain (a wire record counts as an error). */
function chainOf(error) {
  const chain = []
  for (let e = error, n = 0; e !== undefined && e !== null && n < 6; n++) { chain.push(e); e = typeof e === 'object' ? e.cause : undefined }
  return chain
}

/**
 * Why a question's request ended without an answer. Returns { kind, basis }:
 *   timeout   the question itself timed out: ASK_TIMED_OUT anywhere on the error or its cause chain (an Error, or the bare wire
 *             record {name, code}), a TimeoutError, the text "timed out" (unless it carries a network/system error code), or an
 *             abort-type end after the known deadline (expiresAt), or, when no deadline is known, at DSH's default window.
 *   cancelled the user cancelled it (ASK_CANCELLED).
 *   detached  anything else (disconnect, parent turn abort, ASK_ABORTED with no timeout evidence, a generic error): the live request
 *             is gone but nobody decided the question is over, so the item stays open and is answered through the session.
 * The deadline inferences need an abort-type end (the request signal, ASK_ABORTED, AbortError or a dropped event source) so an
 * unrelated error that happens near 120 s is not mistaken for a timeout.
 */
export function classifyClose(error, { source = 'rejection', elapsedMs = 0, expiresAt, now = 0 } = {}) {
  try {
    const chain = chainOf(error)
    const codes = chain.map(codeOf).filter(Boolean)
    if (codes.includes('ASK_TIMED_OUT')) return { kind: 'timeout', basis: 'code' }
    if (codes.includes('ASK_CANCELLED')) return { kind: 'cancelled', basis: 'code' }
    if (chain.some((e) => e?.name === 'TimeoutError')) return { kind: 'timeout', basis: 'name' }
    if (chain.some((e) => /timed out/i.test(messageOf(e)) && !SYSTEM_CODE.test(codeOf(e) ?? ''))) return { kind: 'timeout', basis: 'message' }
    const abortLike = source === 'abort' || codes.includes('ASK_ABORTED')
      || chain.some((e) => e?.name === 'AbortError' || /forwarded Remote event source ended/i.test(messageOf(e)))
    if (abortLike && Number.isFinite(expiresAt) && now >= expiresAt - WINDOW_SLACK_BEFORE_MS) return { kind: 'timeout', basis: 'deadline' }
    if (abortLike && !Number.isFinite(expiresAt) && elapsedMs >= DEFAULT_ASK_WINDOW_MS - WINDOW_SLACK_BEFORE_MS && elapsedMs <= DEFAULT_ASK_WINDOW_MS + WINDOW_SLACK_AFTER_MS) return { kind: 'timeout', basis: 'default-window' }
    return { kind: 'detached', basis: abortLike ? 'abort' : 'error' }
  } catch { return { kind: 'detached', basis: 'unclassified' } }
}

/** Bounded map: the oldest entry goes when it is full. */
function boundedMap(limit) {
  const map = new Map()
  return {
    set(key, value) { map.delete(key); map.set(key, value); if (map.size > limit) map.delete(map.keys().next().value) },
    get: (key) => map.get(key),
    delete: (key) => map.delete(key),
  }
}

const MAX_CUSTOM_ANSWER = 20_000

/** One validated answer per question (options must exist, one choice unless multiSelect, something chosen or typed); undefined when the batch is not acceptable. */
function cleanAnswers(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) return undefined
  const ids = new Set()
  for (const a of answers) {
    const q = questions.find((x) => x.id === a?.id)
    if (!q || ids.has(a.id) || !Array.isArray(a.selected)) return undefined
    if (typeof a.custom === 'string' && a.custom.length > MAX_CUSTOM_ANSWER) return undefined // refuse before any cleaning (a peer or phone body)
    if (q.options !== undefined && !Array.isArray(q.options)) return undefined // a payload from a peer app can be malformed
    ids.add(a.id)
    const labels = (q.options ?? []).map((o) => o?.label)
    if (a.selected.some((v) => !labels.includes(v))) return undefined
    if (!a.selected.length && !(typeof a.custom === 'string' && a.custom.trim())) return undefined
    if (a.selected.length > 1 && !q.multiSelect) return undefined
  }
  return answers.map((a) => ({ id: a.id, selected: a.selected, ...(typeof a.custom === 'string' && a.custom.trim() ? { custom: a.custom.trim() } : {}) }))
}

/** True when every answer is exactly the recommended option the assistant already carried on with. */
function isDefaultAnswer(questions, clean) {
  return questions.every((q) => {
    const rec = recommendedOf(q)
    const a = clean.find((x) => x.id === q.id)
    return rec !== undefined && a && !a.custom && a.selected.length === 1 && a.selected[0] === rec
  })
}

/**
 * How long the auto-answer waits before it acts on a question, as the window of its wait in ms; undefined when it must not act: the request
 * is not a timed wait (legacy blocking ask, indefinite card-keyed ask), the model passed timeout -1 (no deadline), or a question carries a
 * presentation intent (plan review). A positive timeout the model passed is the window; with none, the configured default window.
 */
function answerWindowMs(req, seconds, defaultWindowMs) {
  if (req.wait?.timed !== true || seconds === -1) return undefined
  if ((req.questions ?? []).some((q) => q?.intent !== undefined)) return undefined
  return seconds > 0 ? seconds * 1000 : defaultWindowMs
}

/**
 * autoAnswer / autoAnswerLeadMs: a pending TIMED question (wait.timed) whose every sub-question marks a recommended option is answered with
 * those options this long before its deadline; 0 or autoAnswer false leaves every question to the user. The deadline is the ask's own
 * positive timeout, else defaultWindowMs (the ask_user_question row's timeout: the plugin cannot read it, so config questionWindowSeconds
 * must match it). Known limitation: the plugin cannot see the card's "Take time" or an editing hold, so it may answer while the user is
 * still working on the card.
 * replyGraceMs: a done card younger than this (default 30 s) is not closed by a message typed in its session (a queued message is not a reply to it).
 * keepDone: how many open done cards ('completed') one session keeps (default 20, an invalid value falls back to it); past it the oldest is
 * resolved as 'trimmed' and logged.
 */
export function installCapture(ctx, { store, summarizer, expireOlder = true, log = () => {}, now = Date.now, autoAnswer = true, autoAnswerLeadMs = DEFAULT_AUTO_ANSWER_LEAD_MS, defaultWindowMs = DEFAULT_ASK_WINDOW_MS, keepDone = DEFAULT_KEEP_DONE, replyGraceMs = DEFAULT_REPLY_GRACE_MS, handoffOf = () => undefined, disposeGraceMs = DEFAULT_DISPOSE_GRACE_MS, controllerOf = () => undefined, summaryContextMessages = DEFAULT_SUMMARY_CONTEXT }) {
  const contextCount = Number.isInteger(summaryContextMessages) && summaryContextMessages >= 0 ? summaryContextMessages : DEFAULT_SUMMARY_CONTEXT
  const offeredHandoffs = new Set() // 'session|path' of handoff notes already offered on a done card (a mid-session handoff is offered once)
  const keep = Number.isInteger(keepDone) && keepDone > 0 ? keepDone : DEFAULT_KEEP_DONE
  const children = new Set()
  const lastHuman = new Map() // session id -> "<human message count>:<last text>" seen at the previous step (tells a newly typed message from the same history)
  const silencedBy = new Map() // session id -> id of the archive card whose following done card was already skipped (one message is enough, once per card)
  const autoTimers = new Set() // pending auto-answer timers, cleared when their question ends and on dispose
  const pending = new Map() // item id -> { type, ... }
  const timeouts = boundedMap(MAX_NOTES) // question callId -> the ask's timeout in seconds, or -1 (no deadline)
  const toolNotes = boundedMap(MAX_NOTES) // tool callId -> summary line
  const controller = new AbortController()
  const handlers = {}
  const lateInFlight = new Set() // expired question items whose late answer from the card is being sent
  const detachedInFlight = new Set() // detached open question items whose card answer is being sent
  const askCalls = new Map() // agent id -> [{ callId, at }]: ask_user_question calls seen at tools/pre-execute, for a request that carries no call id
  const seen = new Set() // ids of the sessions whose events this app saw: sessions it can reach (the hub hands it their unowned items)
  const note = (event) => {
    const id = event?.agent?.id
    if (typeof id !== 'string' || !id) return
    seen.delete(id)
    seen.add(id)
    if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value) // memory: oldest first, the set never grows without bound
  }
  const on = (name, fn, options) => {
    const watched = (event, ...rest) => { note(event); return fn(event, ...rest) }
    handlers[name] = watched
    ctx.on(name, watched, options)
  }

  const titleOf = (agent) => {
    try { return ctx.get?.('sessionTitle')?.get(agent?.session)?.title } catch { return undefined }
  }
  const baseOf = (agent) => ({ sessionId: agent.id, sessionTitle: titleOf(agent) ?? agent.devTitle ?? '', workspace: agent.session?.header?.cwd })
  const nameOf = (item) => item?.title || item?.sessionTitle || item?.id // how a log line names an item
  const guard = (fn, fallback) => {
    try { return fn() } catch (error) { log('capture: ' + (error?.message ?? error)); return fallback }
  }
  // Performance: the open items of one session without copying the whole store (every step of every session asks); a store without peekOpen falls back to list().

  /**
   * The session keeps at most `limit` open done cards (default `keep`): the oldest beyond that are resolved as 'trimmed' (with the limit that
   * hid them), each with a log line. Only open cards count, so a card already hidden as no-action takes no place. Memory: the list cannot grow
   * without bound.
   */
  function trimDone(sessionId, limit = keep) {
    guard(() => {
      const cards = openOfSession(store, sessionId).filter((i) => i.type === 'completed')
      for (const old of cards.slice(0, Math.max(0, cards.length - limit))) {
        if (store.resolve(old.id, { kind: 'trimmed', by: 'auto', limit })) log('capture: trimmed done item "' + nameOf(old) + '" (' + old.id + ') of session ' + sessionId + ': the session has more than ' + limit + ' open done items')
      }
    })
  }

  on('subagent/start', (info) => { if (info?.id) children.add(info.id) })
  on('subagent/end', (info) => { children.delete(info?.id) })

  const noteAsk = (agentId, callId) => {
    const list = (askCalls.get(agentId) ?? []).filter((c) => now() - c.at < PAIR_WINDOW_MS && c.callId !== callId)
    askCalls.set(agentId, [...list, { callId, at: now() }].slice(-10))
  }
  /** The call id of this agent's oldest ask_user_question call not yet matched to a request (or the named one, now matched). */
  const claimAsk = (agentId, callId) => {
    const list = (askCalls.get(agentId) ?? []).filter((c) => now() - c.at < PAIR_WINDOW_MS)
    const at = callId === undefined ? 0 : list.findIndex((c) => c.callId === callId)
    const [claimed] = at < 0 ? [] : list.splice(at, 1)
    askCalls.set(agentId, list)
    return claimed?.callId
  }

  // What each pending call will do, so a permission card can say it; the question timeout comes from the same event.
  on('tools/pre-execute', async (exec, next) => {
    guard(() => {
      if (exec?.name === 'ask_user_question' && exec.callId !== undefined && exec.agent?.id !== undefined) noteAsk(exec.agent.id, exec.callId)
      if (exec?.name === 'ask_user_question' && Number.isInteger(exec.arguments?.timeout) && (exec.arguments.timeout > 0 || exec.arguments.timeout === -1)) timeouts.set(exec.callId, exec.arguments.timeout)
      else if (exec?.callId) {
        const path = [exec.arguments?.file_path, exec.arguments?.path].find((v) => typeof v === 'string' && v)
        toolNotes.set(exec.callId, { summary: summarizeTool(exec.name, exec.arguments), detail: toolDetail(exec.name, exec.arguments), path, extraArgs: hasExtraToolArgs(exec.arguments) })
      }
    })
    return next()
  })

  on('user-questions/request', (req, next) => {
    const agent = req?.agent
    if (!agent || children.has(agent.id)) return next()
    // The request normally names its call; when it does not, the call seen at tools/pre-execute for this agent is the one.
    const callId = guard(() => claimAsk(agent.id, req.wait?.callId)) ?? req.wait?.callId
    const startedAt = now()
    const seconds = callId === undefined ? undefined : timeouts.get(callId)
    // A session asks one live question at a time: an older open question of this session (its request ended without an answer, detached) can never
    // reach the assistant now, so it leaves the list and the new question is the one to answer.
    if (expireOlder) guard(() => expireDetachedQuestions(store, openOfSession(store, agent.id), { skip: (old) => old.key === callId || detachedInFlight.has(old.id) }))

    let item
    try {
      item = store.add({
        type: 'question', ...baseOf(agent), key: callId,
        ...(seconds > 0 ? { expiresAt: startedAt + seconds * 1000 } : {}),
        payload: { questions: req.questions ?? [], callId },
      })
    } catch (error) { log('capture: ' + error); return next() }
    if (callId !== undefined) timeouts.delete(callId)
    // The request's own signal (DSH's timeout and cancel). The handlers below this one, the session's question card among them, get a signal that
    // also fires when the queue answers (or auto-answers) first: the card ends its wait on that signal, so it closes instead of staying open
    // for a question that was already answered.
    const requestSignal = req.signal
    const answeredHere = new AbortController()
    return new Promise((resolve, reject) => {
      let done = false
      let timer
      const clearAuto = () => { clearTimeout(timer); autoTimers.delete(timer) }
      const finish = (fn) => {
        if (done) return false
        done = true
        pending.delete(item.id)
        clearAuto()
        requestSignal?.removeEventListener('abort', onAbort)
        fn()
        return true
      }
      // Only a real timeout or the user's own cancel closes the item; any other end of the request leaves it open, flagged detached.
      const closeOut = (reason, source) => guard(() => {
        const elapsedMs = now() - startedAt
        const verdict = classifyClose(reason, { source, elapsedMs, expiresAt: item.expiresAt, now: now() })
        log('capture: question ' + item.id + ' ended without an answer: name=' + oneLine(reason?.name) + ' code=' + oneLine(reason?.code) + ' message="' + oneLine(messageOf(reason)) + '" after ' + Math.round(elapsedMs / 1000) + 's via ' + source + ' -> ' + verdict.kind + ' (' + verdict.basis + ')')
        if (verdict.kind === 'timeout') store.resolve(item.id, { kind: 'expired', assumed: (req.questions ?? []).map(recommendedOf).filter(Boolean) })
        else if (verdict.kind === 'cancelled') store.resolve(item.id, { kind: 'cancelled' })
        else store.update(item.id, { detached: true })
      })
      const onAbort = () => finish(() => { const reason = requestSignal.reason; closeOut(reason, 'abort'); reject(reason ?? new Error('aborted')) })
      pending.set(item.id, {
        type: 'question', questions: req.questions ?? [],
        // Resolve first, then end the card's wait: its ASK_ABORTED rejection reaches a request that already has its answer and is ignored.
        answer: (answers, by = 'card', { resolution } = {}) => finish(() => { guard(() => store.resolve(item.id, resolution ?? { kind: 'answered', by, answers })); resolve({ answers }); answeredHere.abort() }),
        // The session handled it (a reply there, the call returned): the item leaves now, the request itself is still DSH's to settle.
        handledElsewhere: (resolution) => { pending.delete(item.id); clearAuto(); return guard(() => store.resolve(item.id, resolution), false) },
      })
      if (requestSignal?.aborted) return void onAbort()
      requestSignal?.addEventListener('abort', onAbort, { once: true })
      try { req.signal = requestSignal === undefined ? answeredHere.signal : AbortSignal.any([requestSignal, answeredHere.signal]) } catch { /* a request that cannot be changed keeps its own signal: the card then stays until the session ends the call */ }
      // Shortly before the question would time out, the recommended options are taken for the user (like a card answer), and a done card says so.
      const windowMs = autoAnswer && autoAnswerLeadMs > 0 ? answerWindowMs(req, seconds, defaultWindowMs) : undefined
      const delay = windowMs === undefined ? 0 : startedAt + windowMs - autoAnswerLeadMs - now()
      if (delay > 0) {
        timer = setTimeout(() => autoAnswerQuestion(item, req.questions ?? []), delay)
        timer.unref?.()
        autoTimers.add(timer)
      }
      Promise.resolve().then(() => next()).then(
        (result) => finish(() => { guard(() => store.resolve(item.id, { kind: 'answered', by: 'screen', answers: result?.answers })); resolve(result) }),
        (error) => finish(() => { closeOut(error, 'rejection'); reject(error) }),
      )
    })
  }, { prepend: true }) // outermost: after a plugin reload the web client's answerer is already registered and never calls next()

  on('approval/request', (req, next) => {
    const agent = req?.agent
    if (!agent || children.has(agent.id)) return next()
    let item
    try {
      const note = req.callId === undefined ? undefined : toolNotes.get(req.callId)
      item = store.add({
        type: 'permission', ...baseOf(agent), key: req.callId,
        payload: { toolName: req.toolName, summary: note?.summary ?? summarizeTool(req.toolName), ...(note?.detail ? { detail: note.detail } : {}), ...(note?.path ? { path: note.path } : {}), ...(note?.extraArgs ? { extraArgs: true } : {}), reason: typeof req.reason === 'string' ? req.reason : undefined, callId: req.callId },
      })
    } catch (error) { log('capture: ' + error); return next() }
    return new Promise((resolve, reject) => {
      let done = false
      const finish = (fn) => {
        if (done) return false
        done = true
        pending.delete(item.id)
        if (req.callId !== undefined) toolNotes.delete(req.callId)
        req.signal?.removeEventListener('abort', onAbort)
        fn()
        return true
      }
      const kindOf = (outcome) => (outcome === 'rejected' ? 'denied' : String(outcome).startsWith('allowed') ? 'approved' : 'cancelled')
      const cancel = (why) => guard(() => { store.resolve(item.id, { kind: 'cancelled' }); log('capture: permission ' + item.id + ' cancelled: ' + why) })
      const onAbort = () => finish(() => { cancel('the request was aborted'); resolve('cancelled') })
      pending.set(item.id, {
        type: 'permission',
        // Its session was archived: the card leaves now; the request itself is settled by the session's own abort (finish then finds nothing left to resolve).
        handledElsewhere: (resolution) => { pending.delete(item.id); return guard(() => store.resolve(item.id, resolution), false) },
        decide: (decision, { resolution } = {}) => finish(() => {
          guard(() => store.resolve(item.id, resolution ?? { kind: decision === 'approve' ? 'approved' : 'denied', by: 'card' }))
          resolve(decision === 'approve' ? 'allowed-once' : 'rejected')
        }),
      })
      if (req.signal?.aborted) return void onAbort()
      req.signal?.addEventListener('abort', onAbort, { once: true })
      Promise.resolve().then(() => next()).then(
        (outcome) => finish(() => { guard(() => store.resolve(item.id, { kind: kindOf(outcome), by: 'screen' })); resolve(outcome) }),
        (error) => finish(() => { cancel('the request failed: ' + oneLine(messageOf(error))); reject(error) }),
      )
    })
  }, { prepend: true })

  on('agent/turn-stopping', async ({ agent } = {}) => {
    if (!agent || children.has(agent.id)) return
    let request = ''
    let history = []
    const reply = guard(() => {
      const messages = agent.session.deriveMessages()
      const lastUser = messages.filter((m) => m.role === 'user').at(-1)
      const lastAssistant = messages.filter((m) => m.role === 'assistant').at(-1)
      request = textOf(lastUser?.content).trim().slice(0, MAX_REQUEST)
      const text = textOf(lastAssistant?.content).trim()
      if (text && contextCount > 0) history = guard(() => historyOf(messages, Math.min(...[lastUser, lastAssistant].filter(Boolean).map((m) => messages.lastIndexOf(m))), contextCount), [])
      return text
    }, '')
    // One message is enough: the finished turn that follows an archive offer adds no done card next to the open archive card.
    // Only that one turn is silent (per archive card): a session that keeps working after the offer must not hide its later results.
    // The token is taken before the empty-reply return: a tool-only offer turn still uses it up.
    const offer = guard(() => openOfSession(store, agent.id).find((i) => i.type === 'archive'))
    if (offer && silencedBy.get(agent.id) !== offer.id) { silencedBy.set(agent.id, offer.id); return }
    // A question card is waiting for the user's answer: only the question is shown, not a done card next to it (the user would have to confirm both).
    if (guard(() => openOfSession(store, agent.id).some((i) => i.type === 'question' && !i.detached), false)) return
    if (!reply) return
    // A handoff written in the middle of the session may not be named in this final reply: name it, so the card offers Follow handoff (once per note).
    let shown = reply
    guard(() => {
      const note = handoffOf(agent.id)
      const key = agent.id + '|' + note
      if (typeof note === 'string' && note && !offeredHandoffs.has(key)) {
        offeredHandoffs.add(key)
        if (offeredHandoffs.size > 500) offeredHandoffs.delete(offeredHandoffs.values().next().value)
        if (!handoffFollowableText(reply)) shown = reply + '\n\nHandoff written to `' + note + '`'
      }
    })
    const item = guard(() => store.add({ type: 'completed', ...baseOf(agent), payload: { reply: shown, ...(request ? { request } : {}) } }))
    if (!item) return
    // Memory: the cap proper applies after the summarizer's verdict (a card hidden as no-action must not push a real one out); until then
    // only this hard upper bound keeps a verdict that never comes from piling cards up.
    trimDone(item.sessionId, keep * 2)
    // The card is usable at once with the fallback; the model summary replaces it when it arrives.
    guard(() => store.update(item.id, { summary: fallbackSummary(reply), summarySource: 'fallback' }))
    void summarizer.summarize(reply, { signal: controller.signal, request, history }).then((r) => {
      if (r?.text) guard(() => store.update(item.id, { summary: r.text, summarySource: r.source, ...(r.title ? { title: r.title } : {}) }))
      if (typeof r?.actionable === 'boolean') guard(() => store.update(item.id, { actionable: r.actionable }))
      if (r?.actionable === false) hideNoAction(item.id)
      trimDone(item.sessionId) // the verdict is in: count the cards still open
    }, () => trimDone(item.sessionId)) // a failed summary keeps the card with its fallback summary, so the cap applies to it
  })

  /**
   * Rule: a finished message with nothing for the user does not stay in the list. It is resolved (kind 'no-action'), so it
   * is still found under Resolved with its summary, can be reopened, and a log line names it. Only while it is still open:
   * an item the user already reviewed or replied to keeps that resolution. Items that older data records as replaced by it come
   * back, because the older message may be the one that needs the user (nothing is replaced by a newer result any more).
   */
  function hideNoAction(id) {
    guard(() => {
      const item = store.get(id)
      if (item?.decision) return // the triage judge needs a user decision here: the card must stay open
      if (!store.resolve(id, { kind: 'no-action', by: 'auto' })) return
      log('capture: hid done item "' + nameOf(item) + '" (no action needed): ' + String(item?.summary ?? '').slice(0, 160))
      let back = 0
      for (const o of store.list({ status: 'resolved' })) {
        if (o.type === 'completed' && o.sessionId === item.sessionId && o.resolution?.kind === 'superseded' && o.resolution.newerId === id && store.reopen(o.id)) back++
      }
      if (back) log('capture: brought back ' + back + ' earlier done item(s) the hidden one had replaced')
    })
  }

  // The user typed into the session again: its finished-work cards have been answered. Only a message the user wrote counts: injected
  // context (background jobs, reminders, goal rounds) and a reply to a question do not.
  on('agent/pre-step', async ({ agent, messages } = {}, next) => {
    guard(() => {
      if (!agent || !messages?.length) return
      // Only role 'user' messages: isHumanMessage alone accepts any message without a source (assistant and tool messages included).
      const humans = messages.filter((m) => m?.role === 'user' && isHumanMessage(m))
      const human = humans.length > 0
      const open = openOfSession(store, agent.id)
      // A question of that session the user answered there: a reply to it, or a plain message of their own.
      for (const item of open) {
        if (item.type !== 'question') continue
        const answered = human || messages.some((m) => m?.source?.kind === 'user-question-reply' && m.source.callId === item.key)
        if (answered && !detachedInFlight.has(item.id)) closeOpen(item.id, { kind: 'answered', by: 'session' }, 'the user answered in the session')
      }
      if (!human) return
      // Real work typed while an archive card is open: that turn's result must get its done card (the silence belongs to the offer's own turn only).
      // The /archive-offer message itself is the offer, so it keeps the silence for the turn that follows.
      // Only a message that is NEW since the previous step counts (every step carries the whole history, and a marker can open the card mid-turn).
      const archiveCard = open.find((i) => i.type === 'archive')
      const raw = textOf(humans.at(-1)?.content)
      // A fixed-size fingerprint (count, length, head and tail), not the text: a huge pasted message must not be kept per live session.
      const key = humans.length + ':' + raw.length + ':' + raw.slice(0, 64) + ':' + raw.slice(-64)
      // The first step seen for a session (e.g. after a reload with a card open) has nothing to compare with: it records the key, it does not re-arm.
      const previous = lastHuman.get(agent.id)
      const isNew = previous !== undefined && previous !== key
      lastHuman.set(agent.id, key)
      if (archiveCard && isNew) {
        const typed = (raw.includes('<system-reminder>') ? withoutReminders(raw) : raw).trim()
        if (!parseArchiveCommand(typed)) silencedBy.set(agent.id, archiveCard.id)
      }
      const grace = Number.isFinite(replyGraceMs) && replyGraceMs > 0 ? replyGraceMs : 0
      for (const item of open) {
        if (item.type === 'completed' && now() - item.createdAt >= grace && store.resolve(item.id, { kind: 'replied', by: 'session' })) log('capture: done item "' + nameOf(item) + '" closed: the user replied in the session')
      }
    })
    return next()
  })

  // The session's own event feed is the reliable signal for a question: the reply that answers it, or the tool call returning.
  on('session/event', (session, event) => {
    guard(() => {
      if (!session || !event) return
      if (event.type === 'user/message' && event.data?.source?.kind === 'user-question-reply') settleQuestion(String(session.id), event.data.source.callId, { answers: replyAnswers(event.data.content) })
      else if (event.type === 'tool/result') {
        claimAsk(String(session.id), event.data?.message?.toolCallId) // a call that returned without ever reaching us cannot name a later request
        settleQuestion(String(session.id), event.data?.message?.toolCallId, { result: event.data.message })
      }
    })
  }, { global: true })

  /** Close an open question or permission item from outside its request: through its pending entry when it has one, else (detached) directly. */
  function closeOpen(id, resolution, why) {
    const entry = pending.get(id)
    const closed = entry ? entry.handledElsewhere(resolution) : guard(() => store.resolve(id, resolution), false)
    if (closed) log('capture: question ' + id + ' closed from outside: ' + why)
    return closed
  }

  /**
   * The recommended options, taken shortly before the question's deadline: settles the request like a card answer, then adds a done card
   * that says what was decided (not summarized, never hidden as no-action; the user's next message in the session closes it).
   */
  function autoAnswerQuestion(item, questions) {
    guard(() => {
      const answers = recommendedAnswers(questions)
      const clean = answers && cleanAnswers(questions, answers)
      if (!clean) return void log('capture: question ' + item.id + ' not auto-answered: no usable recommended answer for it')
      if (!pending.get(item.id)?.answer(clean, 'auto')) return void log('capture: question ' + item.id + ' not auto-answered: its request is no longer pending')
      log('capture: question ' + item.id + ' auto-answered with the recommended option: ' + clean.map((a) => a.selected.map(shownLabel).join(', ')).join(' | '))
      const text = autoAnswerText(questions, clean)
      store.add({
        type: 'completed', sessionId: item.sessionId, sessionTitle: item.sessionTitle, workspace: item.workspace, title: 'Question auto-answered',
        summary: text, summarySource: 'auto', actionable: true, payload: { reply: text },
      })
      trimDone(item.sessionId)
    })
  }

  /**
   * A card answer for a question whose live request ended (detached, still open): steer it into the session as DSH's own late
   * reply. When DSH no longer holds the question, or the session is gone, the answer is refused and the item expires (never silently).
   */
  async function answerDetached(item, answers) {
    const clean = cleanAnswers(item.payload?.questions ?? [], answers)
    if (!clean) return { ok: false, error: 'bad-answer' }
    if (detachedInFlight.has(item.id)) return { ok: false, error: 'not-pending' }
    const service = guard(() => ctx.get?.('userQuestions'))
    if (typeof service?.answer !== 'function') return { ok: false, error: 'no-controller' }
    const callId = item.payload?.callId ?? item.key
    const agent = guard(() => ctx.get?.('agents')?.get(item.sessionId))
    const gone = (error, why) => {
      guard(() => store.resolve(item.id, { kind: 'expired', assumed: [] }))
      log('capture: question ' + item.id + ' expired: ' + why)
      return { ok: false, error }
    }
    if (!agent) return gone('no-session', 'the session is not running any more')
    if (callId === undefined) return gone('not-pending', 'the question has no call id to answer through')
    detachedInFlight.add(item.id) // its reply reaching the session must not re-label the item before we record it
    let accepted
    try { accepted = await service.answer(agent, callId, { answers: clean }) } catch (error) {
      detachedInFlight.delete(item.id)
      const code = error?.code
      if (code === 'CALLER_NOT_LIVE' || code === 'DELEGATED_CALLER') return gone('no-session', 'DSH no longer has the calling session live')
      return { ok: false, error: code === 'REPLY_QUEUED' ? 'reply-queued' : code === 'BAD_ANSWER' ? 'bad-answer' : String(error?.message ?? error) }
    }
    detachedInFlight.delete(item.id)
    if (!accepted) return gone('not-pending', 'DSH no longer holds the question')
    guard(() => store.resolve(item.id, { kind: 'answered', by: 'card', answers: clean }))
    return { ok: true }
  }

  /**
   * A card answer for a question that outlived a DSH restart (restarted): the question request died with the old process, so the answer
   * reaches the session as a NEW user message (queued), never through the question service. A transient failure keeps the card open; an unknown session expires it.
   * The requestId `question-<id>` is stable so a retry after a timeout can be deduplicated by the controller (assumed, not verified here).
   */
  async function answerRestarted(item, answers) {
    const clean = cleanAnswers(item.payload?.questions ?? [], answers)
    if (!clean) return { ok: false, error: 'bad-answer' }
    if (detachedInFlight.has(item.id)) return { ok: false, error: 'not-pending' }
    const controller = guard(() => controllerOf())
    if (typeof controller?.prompt !== 'function') return { ok: false, error: 'no-controller' }
    detachedInFlight.add(item.id) // the message reaching the session must not re-label the item before we record it
    try {
      await controller.prompt({ requestId: 'question-' + item.id, sessionId: item.sessionId, mode: 'queue', content: [{ type: 'text', text: restartedAnswerText(item.payload?.questions ?? [], clean) }] }, AbortSignal.timeout(RESTART_PROMPT_TIMEOUT_MS))
    } catch (error) {
      log('capture: question ' + item.id + ' answer not sent: ' + String(error?.code ?? error?.name ?? 'error').slice(0, 40)) // the code only: an error message can carry a path
      if (error?.code === 'session/not-found') { // the session is gone for good (closed just before the restart): no answer can ever reach it
        guard(() => store.resolve(item.id, { kind: 'expired', assumed: [] }))
        return { ok: false, error: 'no-session' }
      }
      return { ok: false, error: 'post-failed' }
    } finally { detachedInFlight.delete(item.id) }
    guard(() => store.resolve(item.id, { kind: 'answered', by: 'card', answers: clean }))
    return { ok: true }
  }

  /** Close the question item (open or expired) of this session and call id, once. */
  function settleQuestion(sessionId, callId, { answers, result }) {
    if (callId === undefined) return
    const item = store.list().find((i) => i.type === 'question' && i.key === callId && i.sessionId === sessionId && !detachedInFlight.has(i.id) && (i.status === 'open' || (i.resolution?.kind === 'expired' && !lateInFlight.has(i.id))))
    if (!item) return
    if (item.status === 'open') {
      if (result && isPendingResult(result.content)) {
        closeOpen(item.id, { kind: 'expired', assumed: (item.payload?.questions ?? []).map(recommendedOf).filter(Boolean) }, 'its wait ran out and the assistant carried on')
      } else {
        const a = answers?.length ? answers : replyAnswers(result?.content)
        closeOpen(item.id, { kind: 'answered', by: 'session', ...(a?.length ? { answers: a } : {}) }, 'answered in the session')
      }
    } else if (answers) {
      store.update(item.id, { resolution: { ...item.resolution, kind: 'answered', by: 'session', ...(answers.length ? { answers } : {}) } })
    }
  }

  on('agent/disposed', (payload) => {
    const id = payload?.agent?.id ?? payload?.id // the other plugins accept both payload shapes
    if (id === undefined) return
    children.delete(id)
    seen.delete(id)
    silencedBy.delete(id)
    lastHuman.delete(id)
    // A DSH shutdown disposes every agent too, so a disposal alone does not mean the user closed the session. A permission dies with its
    // request and closes now; every other card (question, done, on hold, archive, todo, ...) is only closed when the session is still not
    // live after the grace period. On a shutdown the process exits before that timer fires, so the cards stay in the store: a question then
    // comes back flagged detached + restarted (markStaleQuestions / cancelStalePending) and its answer goes out as a new message.
    if (disposeGraceMs <= 0) { // no grace: every open card of the session closes at once (the original behaviour)
      const all = guard(() => store.list({ status: 'open' }).filter((i) => i.sessionId === id).length, 0)
      if (guard(() => store.resolveSession(id, { kind: 'session-ended' }), false)) log('capture: session-ended: closed ' + all + ' open item(s) of session ' + id)
      return
    }
    const mine = guard(() => store.list({ status: 'open' }).filter((i) => i.sessionId === id), [])
    let closed = 0
    for (const item of mine) {
      if (item.type === 'permission' && guard(() => store.resolve(item.id, { kind: 'session-ended' }), false)) closed++
    }
    if (closed) log('capture: session-ended: closed ' + closed + ' open item(s) of session ' + id)
    const closeRest = () => {
      if (guard(() => ctx.get?.('agents')?.get(id), undefined)) return // the session is live again: its cards stay
      const rest = guard(() => store.list({ status: 'open' }).filter((i) => i.sessionId === id).length, 0)
      if (guard(() => store.resolveSession(id, { kind: 'session-ended' }), false)) log('capture: session-ended: closed ' + rest + ' open item(s) of session ' + id)
    }
    const timer = setTimeout(() => { autoTimers.delete(timer); closeRest() }, disposeGraceMs)
    timer.unref?.()
    autoTimers.add(timer)
  })

  return {
    /** True while the card answer of this detached question item is being sent: nothing may resolve the item meanwhile. */
    isBusy: (id) => detachedInFlight.has(id),
    /**
     * Answer a pending question from the card. answers: [{ id, selected, custom? }], one per question. A detached question (its live
     * request ended, the item is still open) is answered through the session instead; that call is asynchronous.
     */
    // `resolution` is a pass-through for the internal Auto actors only; routes never supply it.
    answerQuestion(itemId, answers, { resolution } = {}) {
      const entry = pending.get(itemId)
      if (!entry) {
        const item = store.get(itemId)
        if (item?.type === 'question' && item.status === 'open' && item.detached) return item.restarted ? answerRestarted(item, answers) : answerDetached(item, answers)
        return { ok: false, error: 'not-pending' }
      }
      if (entry.type !== 'question') return { ok: false, error: 'not-pending' }
      const clean = cleanAnswers(entry.questions, answers)
      if (!clean) return { ok: false, error: 'bad-answer' }
      return entry.answer(clean, undefined, { resolution }) ? { ok: true } : { ok: false, error: 'not-pending' }
    },
    /**
     * Answer a question that already expired. The assistant carried on with the recommended option; if the late answer is
     * the same, nothing is sent (the item is just confirmed), otherwise it is steered into the session as a late reply.
     */
    async lateAnswerQuestion(itemId, answers) {
      const item = store.get(itemId)
      if (!item || item.type !== 'question' || item.status !== 'resolved' || item.resolution?.kind !== 'expired') return { ok: false, error: 'not-expired' }
      const questions = item.payload?.questions ?? []
      const clean = cleanAnswers(questions, answers)
      if (!clean) return { ok: false, error: 'bad-answer' }
      if (isDefaultAnswer(questions, clean)) {
        store.update(itemId, { resolution: { ...item.resolution, kind: 'confirmed', by: 'card', answers: clean } })
        return { ok: true, sent: false }
      }
      const agent = guard(() => ctx.get?.('agents')?.get(item.sessionId))
      const service = guard(() => ctx.get?.('userQuestions'))
      if (!agent || typeof service?.answer !== 'function') return { ok: false, error: 'no-session' }
      let accepted
      lateInFlight.add(itemId) // its reply reaching the session must not re-label the item before we record it
      try { accepted = await service.answer(agent, item.payload.callId, { answers: clean }) } catch (error) {
        lateInFlight.delete(itemId)
        const code = error?.code
        return { ok: false, error: code === 'REPLY_QUEUED' ? 'reply-queued' : code === 'BAD_ANSWER' ? 'bad-answer' : String(error?.message ?? error) }
      }
      if (!accepted) { lateInFlight.delete(itemId); return { ok: false, error: 'not-pending' } }
      store.update(itemId, { resolution: { ...item.resolution, kind: 'late-answered', by: 'card', answers: clean } })
      lateInFlight.delete(itemId)
      return { ok: true, sent: true }
    },
    // `resolution` is a pass-through for the internal Auto actors only; routes never supply it.
    decidePermission(itemId, decision, { resolution } = {}) {
      const entry = pending.get(itemId)
      if (!entry || entry.type !== 'permission') return { ok: false, error: 'not-pending' }
      if (decision !== 'approve' && decision !== 'deny') return { ok: false, error: 'bad-decision' }
      return entry.decide(decision, { resolution }) ? { ok: true } : { ok: false, error: 'not-pending' }
    },
    /** The sessions whose events this app has seen and that are not disposed. */
    /** Closes an open question or permission card from outside its request (its session was archived); false when it is not open. */
    closeOpen,
    seenSessionIds: () => [...seen],
    /** The registered event handlers by name (the dev route drives the real code path through them). */
    handlers,
    dispose() { controller.abort(); autoTimers.forEach(clearTimeout); autoTimers.clear() },
  }
}

/**
 * Flags the open questions of an earlier process (only: their ids) as detached + restarted: their request died, the answer goes out as a new
 * message. Hub mode calls it before the first sync so the owner view carries the flags. Returns how many it flagged now (already flagged: 0).
 */
export function markStaleQuestions(store, { only, log } = {}) {
  let n = 0
  for (const item of store.list({ status: 'open' })) {
    if (item.type !== 'question' || (only && !only.has(item.id))) continue
    if (flagRestartedQuestion(store, item, log)) n++
  }
  return n
}

/** Flags one open question as detached + restarted (its request died with the earlier process). Already flagged: nothing, false. */
function flagRestartedQuestion(store, item, log) {
  if (item.restarted === true || !store.update(item.id, { detached: true, restarted: true })) return false
  log?.('capture: question ' + item.id + ' kept open as detached: its request died with the earlier process')
  return true
}

/**
 * After a restart no request is waiting any more: open questions and permission requests can no longer be answered
 * from here, so they leave the queue. Finished-work, merged-PR and PR status items stay. A todo stays too; one that was being started
 * is a failed one now (Retry starts it, reusing a session that was already created); a follow-up that was being sent is failed with the may-have-been-sent warning instead (its prompt may be in the session already). With { only: Set<id> } just those items
 * are looked at; with { log } every item it cancels is named there.
 */
export function cancelStalePending(store, { only, log } = {}) {
  let n = 0
  for (const item of store.list({ status: 'open' })) {
    if (only && !only.has(item.id)) continue // only: the ids that existed before this process (an item of this process has a live request)
    if (item.type === 'todo') {
      if (item.state === 'starting') store.update(item.id, { state: 'failed', error: item.kind === 'followup' ? MAY_HAVE_BEEN_SENT : 'Interrupted by a server restart. Retry to start it.' })
      else if (item.suggesting) store.update(item.id, { suggesting: false })
      continue
    }
    if (item.type === 'paused') continue // the next scan of the session logs decides whether it is still cut off
    if (item.type === 'question') {
      // The live request died with the process, but the user's answer can still reach the session as a new message (answerDetached), so the card stays open.
      flagRestartedQuestion(store, item, log)
      continue
    }
    if (item.type !== 'completed' && item.type !== 'pr-merged' && item.type !== 'archive' && item.type !== 'pr-status' && store.resolve(item.id, { kind: 'cancelled', by: 'restart' })) {
      n++
      log?.('capture: ' + item.type + ' ' + item.id + ' cancelled: its request died with the earlier process')
    }
  }
  return n
}
