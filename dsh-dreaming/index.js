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

  /**
   * The card (or question card), then apply. Shared by /dream and the automatic dream.
   * `detach` (the manual command): return as soon as the Dreaming card is on the queue and finish in the background. DSH keeps the composer
   * locked until a command handler returns, so waiting for the user's decision here would freeze the session's input. The pending card is
   * not tied to the command's signal, so ending the command does not cancel it.
   */
  async function approveAndApply({ r, agent, signal, detach = false }) {
    // The Dreaming card in the review queue first; an older queue, or one that cannot show it, falls back to the question card.
    const queue = get('reviewQueue')
    const id = await offerDreamCard({ queue, proposal: r.proposal, reportPath: r.reportPath })
    if (id && detach) {
      void awaitDreamCard({ queue, id })
        .then((verdict) => conclude({ r, verdict }))
        .then((res) => log('dreaming: ' + String(res.text).replace(/\s*\n+\s*/g, ' | ').slice(0, 600)))
        .catch((error) => log('dreaming: finishing the dream failed: ' + String(error?.message ?? error).slice(0, 200)))
      return { kind: 'success', text: `${r.text}\nThe Dreaming card is in the review queue. Nothing is applied until you press Apply there.` }
    }
    let verdict = id ? await awaitDreamCard({ queue, id, signal }) : 'unavailable'
    if (verdict === 'unavailable') verdict = await askApproval({ questions: get('userQuestions'), agent, proposal: r.proposal, reportPath: r.reportPath, signal })
    return conclude({ r, verdict, signal })
  }

  // ---- idle (automatic) dreaming ----
  const autoOn = () => { const s = store.readState().autoDream; return typeof s === 'boolean' ? s : config.autoDream === true }
  const idleMs = (Number.isFinite(config.idleSeconds) && config.idleSeconds > 0 ? config.idleSeconds : 60) * 1000
  const gates = { minHours: config.autoMinHours ?? 24, minSessions: config.autoMinSessions ?? 5 }
  let cardPending = false // an automatic proposal waits for the user: no second one meanwhile
  async function autoRun({ signal }) {
    if (cardPending) return
    const query = get('sessionQuery')
    const llm = get('llm')
    if (!query || !llm) return
    const r = await runDream({ query, llm, store, lock, config, instructions: '', excludeIds: [], now: config.now, signal, gates })
    if (!r.ok) throw new Error('dream not run')
    if (!r.proposal?.changes.length) return
    // The model call is done: the card wait is not tied to the idle signal, so later activity does not cancel it.
    cardPending = true
    void approveAndApply({ r, agent: undefined, signal: undefined }).catch(() => {}).finally(() => { cardPending = false })
  }
  const scheduler = typeof ctx.on === 'function'
    ? createIdleScheduler({ idleMs, enabled: autoOn, run: autoRun, log: config.log ?? log, ...(config.schedulerOptions ?? {}) })
    : undefined
  if (scheduler) installIdleScheduler(ctx, scheduler)
  const autoStatus = () => `Automatic dreaming is ${autoOn() ? 'on' : 'off'}. It starts after ${Math.round(idleMs / 1000)} s with no model call in any session, needs ${gates.minSessions} new session(s) and ${gates.minHours} h since the last dream, and only proposes: nothing is written until you press Apply. Switch with /dream auto on|off.`

  ctx.commands.register({
    name: 'dream',
    description: 'Read recent sessions, propose memory changes with evidence, and apply them only after you approve. `/dream auto on|off|status` controls idle dreaming',
    input: { hint: '[steering instructions | auto on|off|status]' },
    async handler(invocation) {
      const raw = String(invocation.rawInput ?? '').trim()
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
      const agent = invocation.agent
      try {
        const r = await runDream({
          query, llm, store, lock, config,
          instructions: raw,
          excludeIds: [agent?.id, agent?.session?.header?.id].filter(Boolean),
          now: config.now,
          signal: invocation.signal,
        })
        if (!r.ok) return { kind: 'error', text: r.text }
        if (!r.proposal?.changes.length) return { kind: 'success', text: r.text }
        return await approveAndApply({ r, agent, signal: invocation.signal, detach: true })
      } catch (error) {
        return { kind: 'error', text: `Dream failed: ${String(error?.message ?? error).slice(0, 300)}` }
      }
    },
  })
}
