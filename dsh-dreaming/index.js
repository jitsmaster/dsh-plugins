import { homedir } from 'node:os'
import { join } from 'node:path'
import { createLock } from './lock.js'
import { createStore } from './store.js'
import { runDream, applyDream } from './dream.js'
import { askApproval } from './approval.js'
import { askDreamCard } from './dreamcard.js'
import { installMemoryInjection } from './inject.js'

export const name = 'dreaming'
export const inject = ['commands']

const expand = (p) => (typeof p === 'string' && p.startsWith('~') ? join(homedir(), p.slice(1)) : p)

/**
 * `/dream [steering instructions]`: reads recent sessions, writes a report of proposed memory changes and asks for approval on a card (Apply / Reject).
 * Only Apply changes anything. Also appends the memory index to every top-level session's first step (config.inject: false turns that off).
 */
export function apply(ctx, config = {}) {
  const get = (n) => { try { return ctx.get?.(n) ?? ctx[n] } catch { return undefined } }
  const store = config.store ?? createStore(expand(config.stateDir))
  const lock = config.lock ?? createLock(store.dir)
  if (config.inject !== false && typeof ctx.on === 'function') installMemoryInjection(ctx, { store, maxChars: config.injectMaxChars })
  ctx.commands.register({
    name: 'dream',
    description: 'Read recent sessions, propose memory changes with evidence, and apply them only after you approve',
    input: { hint: '[steering instructions]' },
    async handler(invocation) {
      const query = get('sessionQuery')
      const llm = get('llm')
      if (!query || !llm) return { kind: 'error', text: `/dream needs the ${[!query && 'sessionQuery', !llm && 'llm'].filter(Boolean).join(' and ')} service, which this DSH does not provide.` }
      const agent = invocation.agent
      try {
        const r = await runDream({
          query, llm, store, lock, config,
          instructions: String(invocation.rawInput ?? '').trim(),
          excludeIds: [agent?.id, agent?.session?.header?.id].filter(Boolean),
          now: config.now,
          signal: invocation.signal,
        })
        if (!r.ok) return { kind: 'error', text: r.text }
        if (!r.proposal?.changes.length) return { kind: 'success', text: r.text }
        // The Dreaming card in the review queue first; an older queue, or one that cannot show it, falls back to the question card.
        let verdict = await askDreamCard({ queue: get('reviewQueue'), proposal: r.proposal, reportPath: r.reportPath, signal: invocation.signal })
        if (verdict === 'gone') return { kind: 'success', text: `${r.text}\nThe card was closed, nothing was applied. Run /dream again to get a new one.` }
        if (verdict === 'unavailable') verdict = await askApproval({ questions: get('userQuestions'), agent, proposal: r.proposal, reportPath: r.reportPath, signal: invocation.signal })
        if (verdict === 'unavailable') return { kind: 'success', text: `${r.text}\nNo approval card could be shown, so nothing was applied. Read the report and run /dream again once cards work.` }
        if (verdict === 'reject') return { kind: 'success', text: `${r.text}\nRejected: nothing was applied.` }
        if (invocation.signal?.aborted) return { kind: 'success', text: `${r.text}\nThe command was cancelled, so nothing was applied. Run /dream again to get a new card.` }
        const a = await applyDream({ store, lock, proposal: r.proposal, now: config.now, config })
        return { kind: a.ok ? 'success' : 'error', text: a.text }
      } catch (error) {
        return { kind: 'error', text: `Dream failed: ${String(error?.message ?? error).slice(0, 300)}` }
      }
    },
  })
}
