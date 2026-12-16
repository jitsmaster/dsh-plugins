import { homedir } from 'node:os'
import { join } from 'node:path'
import { createLock } from './lock.js'
import { createStore } from './store.js'
import { runDream, applyDream } from './dream.js'
import { askApproval } from './approval.js'
import { offerDreamCard, awaitDreamCard } from './dreamcard.js'
import { installMemoryInjection } from './inject.js'
import { createIdleScheduler, installIdleScheduler } from './schedule.js'

export const name = 'dreaming'
export const inject = ['commands']

const expand = (p) => (typeof p === 'string' && p.startsWith('~') ? join(homedir(), p.slice(1)) : p)
const AUTO_COMMAND = /^(?:auto(?:\s+(on|off|status))?|(on|off|status))$/i // a bare `/dream on` means `/dream auto on`, not a dream steered by the word "on"
const AUTO_TUNE = /^auto\s+(idle|every)(?:\s+(\S+))?$/i // `/dream auto idle 5m`, `/dream auto every 20h`, `... reset`
const RANGES = { idle: { min: 10, max: 86400, units: { s: 1, m: 60, h: 3600 }, hint: '10 s to 24 h, e.g. 90s, 5m, 1h' }, every: { min: 900, max: 30 * 86400, units: { m: 60, h: 3600, d: 86400 }, hint: '15 min to 30 d, e.g. 90m, 20h, 2d' } }
/** `<number><unit>` to seconds, or null when malformed or outside the range of the setting. */
function parseDuration(text, kind) {
  const m = /^(\d+(?:\.\d+)?)([a-z])$/i.exec(String(text ?? ''))
  const r = RANGES[kind]
  const mult = m && r.units[m[2].toLowerCase()]
  if (!mult) return null
  const seconds = Number(m[1]) * mult
  return Number.isFinite(seconds) && seconds >= r.min && seconds <= r.max ? Math.round(seconds) : null
}
const fmtIdle = (s) => (s >= 120 && s % 60 === 0 ? `${s / 60} min` : `${s} s`)

/**
 * `/dream [steering instructions]`: reads recent sessions, writes a report of proposed memory changes and asks for approval on a card (Apply / Reject).
 * Only Apply changes anything. `/dream auto on|off|status` switches idle dreaming: after `idleSeconds` (60) with no model call in any session an automatic
 * dream runs (gated: 24 h and 5 sessions since the last one), is aborted when a session gets busy and only ever proposes. Off by default.
 * Also appends the memory index to every top-level session's first step (config.inject: false turns that off).
 */
export function apply(ctx, config = {}) {
  const get = (n) => { try { return ctx.get?.(n) ?? ctx[n] } catch { return undefined } }
  const store = config.store ?? createStore(expand(config.stateDir))
  const lock = config.lock ?? createLock(store.dir)
  if (config.inject !== false && typeof ctx.on === 'function') installMemoryInjection(ctx, { store, maxChars: config.injectMaxChars })

  // config.log wins; otherwise the host logger, so the outcome of a detached dream (applied, rejected, failed) is not lost.
  const sink = config.log ?? ((m) => ctx.logger?.info?.(m))
  const log = (m) => { try { sink(m) } catch { /* logging must never break a dream */ } }

  /** What a decision means: nothing is applied unless the verdict is 'apply'. */
  async function conclude({ r, verdict, signal }) {
    if (verdict === 'gone') return { kind: 'success', text: `${r.text}\nThe card was closed, nothing was applied. Run /dream again to get a new one.` }
    if (verdict === 'unavailable') return { kind: 'success', text: `${r.text}\nNo approval card could be shown, so nothing was applied. Read the report and run /dream again once cards work.` }
    if (verdict === 'reject') return { kind: 'success', text: `${r.text}\nRejected: nothing was applied.` }
    if (signal?.aborted) return { kind: 'success', text: `${r.text}\nThe command was cancelled, so nothing was applied. Run /dream again to get a new card.` }
    const a = await applyDream({ store, lock, proposal: r.proposal, now: config.now, config })
    return { kind: a.ok ? 'success' : 'error', text: a.text }
  }

  /** The card (or question card), then apply. Shared by the manual and the automatic dream; always runs in the background, never inside a command handler. */
  async function approveAndApply({ r, agent, signal }) {
    // The Dreaming card in the review queue first; an older queue, or one that cannot show it, falls back to the question card.
    const queue = get('reviewQueue')
    const id = await offerDreamCard({ queue, proposal: r.proposal, reportPath: r.reportPath })
    let verdict = id ? await awaitDreamCard({ queue, id, signal }) : 'unavailable'
    if (verdict === 'unavailable') verdict = await askApproval({ questions: get('userQuestions'), agent, proposal: r.proposal, reportPath: r.reportPath, signal })
    return conclude({ r, verdict, signal })
  }

  /** The whole manual dream (scan, model call, card, apply). Resolves to the final { kind, text }; never throws. */
  async function manualDream({ query, llm, raw, agent }) {
    try {
      const r = await runDream({
        query, llm, store, lock, config,
        instructions: raw,
        excludeIds: [agent?.id, agent?.session?.header?.id].filter(Boolean),
        now: config.now,
      })
      if (!r.ok) return { kind: 'error', text: r.text }
      if (!r.proposal?.changes.length) return { kind: 'success', text: r.text }
      return await approveAndApply({ r, agent })
    } catch (error) {
      return { kind: 'error', text: `Dream failed: ${String(error?.message ?? error).slice(0, 300)}` }
    }
  }
  let manualRunning = false

  // ---- idle (automatic) dreaming ----
  const autoOn = () => { const s = store.readState().autoDream; return typeof s === 'boolean' ? s : config.autoDream === true }
  // `idleSeconds` is saved in seconds, `minHours` in hours (scale converts to seconds for the range check).
  const saved = (key, kind, scale = 1) => { const v = store.readState()[key]; const r = RANGES[kind]; return Number.isFinite(v) && v * scale >= r.min && v * scale <= r.max ? v : undefined }
  const idleSeconds = () => saved('idleSeconds', 'idle') ?? (Number.isFinite(config.idleSeconds) && config.idleSeconds > 0 ? config.idleSeconds : 60)
  const minHours = () => saved('minHours', 'every', 3600) ?? (config.autoMinHours ?? 24)
  const gates = () => ({ minHours: minHours(), minSessions: config.autoMinSessions ?? 5 })
  let cardPending = false // an automatic proposal waits for the user: no second one meanwhile
  async function autoRun({ signal }) {
    if (cardPending) return
    const query = get('sessionQuery')
    const llm = get('llm')
    if (!query || !llm) return
    const r = await runDream({ query, llm, store, lock, config, instructions: '', excludeIds: [], now: config.now, signal, gates: gates() })
    if (!r.ok) throw new Error('dream not run')
    if (!r.proposal?.changes.length) return
    // The model call is done: the card wait is not tied to the idle signal, so later activity does not cancel it.
    cardPending = true
    void approveAndApply({ r, agent: undefined, signal: undefined }).catch(() => {}).finally(() => { cardPending = false })
  }
  const scheduler = typeof ctx.on === 'function'
    ? createIdleScheduler({ idleMs: () => idleSeconds() * 1000, enabled: autoOn, run: autoRun, log: config.log ?? log, ...(config.schedulerOptions ?? {}) })
    : undefined
  if (scheduler) installIdleScheduler(ctx, scheduler)
  const autoStatus = () => `Automatic dreaming is ${autoOn() ? 'on' : 'off'}. It starts after ${fmtIdle(idleSeconds())} with no model call in any session, needs ${gates().minSessions} new session(s) and ${+minHours().toFixed(2)} h since the last dream, and only proposes: nothing is written until you press Apply. Switch with /dream auto on|off; tune with /dream auto idle <5m> and /dream auto every <20h> (or reset).`

  ctx.commands.register({
    name: 'dream',
    description: 'Read recent sessions, propose memory changes with evidence, and apply them only after you approve. `/dream auto on|off|status|idle <dur>|every <dur>` controls idle dreaming',
    input: { hint: '[steering instructions | auto on|off|status | auto idle <5m> | auto every <20h>]' },
    async handler(invocation) {
      const raw = String(invocation.rawInput ?? '').trim()
      const tune = AUTO_TUNE.exec(raw)
      if (tune) {
        const kind = tune[1].toLowerCase()
        const key = kind === 'idle' ? 'idleSeconds' : 'minHours'
        const arg = tune[2]
        if (arg?.toLowerCase() === 'reset') store.writeState({ [key]: undefined })
        else if (arg !== undefined) {
          const s = parseDuration(arg, kind)
          if (s === null) return { kind: 'error', text: `Not changed: "${arg}" is not a valid ${kind === 'idle' ? 'idle time' : 'gap'} (${RANGES[kind].hint}).` }
          store.writeState({ [key]: kind === 'idle' ? s : s / 3600 })
        }
        if (kind === 'idle') scheduler?.poke()
        return { kind: 'success', text: autoStatus() }
      }
      const auto = AUTO_COMMAND.exec(raw)
      if (auto) {
        const choice = (auto[1] ?? auto[2])?.toLowerCase()
        if (choice === 'on' || choice === 'off') {
          store.writeState({ autoDream: choice === 'on' })
          if (choice === 'on') scheduler?.poke()
          else scheduler?.stop()
        }
        return { kind: 'success', text: autoStatus() }
      }
      const query = get('sessionQuery')
      const llm = get('llm')
      if (!query || !llm) return { kind: 'error', text: `/dream needs the ${[!query && 'sessionQuery', !llm && 'llm'].filter(Boolean).join(' and ')} service, which this DSH does not provide.` }
      if (manualRunning) return { kind: 'error', text: 'A dream is already running. Its Dreaming card appears in the review queue when it is ready.' }
      manualRunning = true
      // DSH keeps the composer locked and the command entry on screen until the handler returns, and a dream takes minutes (scan, model call, then your decision).
      // So the handler only starts it and returns at once; the work is not tied to the command's signal, and the outcome goes to the log.
      void manualDream({ query, llm, raw, agent: invocation.agent })
        .then((res) => log(`dreaming: ${res.kind}: ${String(res.text).replace(/\s*\n+\s*/g, ' | ').slice(0, 600)}`))
        .catch((error) => log('dreaming: finishing the dream failed: ' + String(error?.message ?? error).slice(0, 200)))
        .finally(() => { manualRunning = false })
      return { kind: 'success', text: 'Dream started in the background. A Dreaming card appears in the review queue when proposals are ready; nothing is applied until you press Apply there. The outcome is written to the DSH log.' }
    },
  })
}
