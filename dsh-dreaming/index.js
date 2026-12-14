import { homedir } from 'node:os'
import { join } from 'node:path'
import { createLock } from './lock.js'
import { createStore } from './store.js'
import { runDream } from './dream.js'

export const name = 'dreaming'
export const inject = ['commands']

const expand = (p) => (typeof p === 'string' && p.startsWith('~') ? join(homedir(), p.slice(1)) : p)

/** Registers `/dream [steering instructions]`: a dry run that reads recent sessions and writes a report of proposed memory changes. Applies nothing. */
export function apply(ctx, config = {}) {
  const get = (n) => { try { return ctx.get?.(n) ?? ctx[n] } catch { return undefined } }
  const store = config.store ?? createStore(expand(config.stateDir))
  const lock = config.lock ?? createLock(store.dir)
  ctx.commands.register({
    name: 'dream',
    description: 'Dry run: read recent sessions and write a report of proposed memory changes (applies nothing)',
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
        return { kind: r.ok ? 'success' : 'error', text: r.text }
      } catch (error) {
        return { kind: 'error', text: `Dream failed: ${String(error?.message ?? error).slice(0, 300)}` }
      }
    },
  })
}
