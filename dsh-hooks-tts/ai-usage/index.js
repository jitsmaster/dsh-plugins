/**
 * AI usage audit wiring: feeds session events to the tracker, persists every record to a ledger,
 * links handoff continuations into chains, and writes the vault notes (AI usage/<month>/<day>.md
 * and CTnP/AI Usage by Ticket/AB#<id>.md) on turn stop and dispose.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { listSpawned } from '../spawned.js'
import { createUsageTracker } from './tracker.js'
import { createLedger } from './ledger.js'
import { dailyNotePath, renderDaily, renderTicket, ticketNotePath } from './render.js'

const DEFAULT_FLUSH_DELAY_MS = 5000

const DEFAULT_VAULT = 'D:\\dev\\Notes\\Dev Tasks'

export function installAiUsage(ctx, config = {}, stateDir) {
  const tracker = createUsageTracker()
  const ledger = createLedger(join(stateDir, 'ai-usage', 'ledger.jsonl'))
  try { ledger.replay(tracker) } catch { /* corrupt ledger never blocks startup */ }
  tracker.onRecord = ledger.append
  const vault = config.aiUsageVaultDir ?? DEFAULT_VAULT
  const flushDelayMs = Number.isFinite(config.aiUsageFlushDelayMs) && config.aiUsageFlushDelayMs >= 0 ? config.aiUsageFlushDelayMs : DEFAULT_FLUSH_DELAY_MS
  const ids = new WeakMap()
  const linked = new Set()

  const syncLinks = () => {
    try {
      for (const { from, to } of listSpawned()) {
        const key = `${from}>${to}`
        if (!linked.has(key)) { linked.add(key); tracker.link(from, to) }
      }
    } catch { /* never throws */ }
  }

  const warn = (error) => { try { ctx.logger?.warn?.(`ai-usage: could not write notes: ${error?.message ?? error}`) } catch { /* ignore */ } }
  const yieldLoop = () => new Promise((resolve) => setImmediate(resolve))
  const lastWritten = new Map() // note path -> text on disk, so an unchanged note costs no write
  let queue = Promise.resolve()
  let timer

  const atomicWriteAsync = async (path, text) => {
    await mkdir(dirname(path), { recursive: true })
    const tmp = `${path}.tmp`
    await writeFile(tmp, text)
    await rename(tmp, path)
  }
  const writeIfChanged = async (path, text) => {
    let current = lastWritten.get(path)
    if (current === undefined) current = await readFile(path, 'utf8').catch(() => undefined)
    if (current === text) { lastWritten.set(path, text); return }
    await atomicWriteAsync(path, text)
    lastWritten.set(path, text)
  }

  /** Render every daily and ticket note and write the ones that changed. Async and yielding: it never holds the host's event loop. */
  const writeAll = async () => {
    const days = new Set()
    const ids = new Set()
    for (const s of tracker.sessions()) {
      if (s.kind !== 'untracked') for (const d of Object.keys(s.byDay)) days.add(d)
      if (s.kind === 'ticket') for (const t of s.tickets) ids.add(t)
    }
    if (days.size === 0) return
    for (const d of days) { await yieldLoop(); await writeIfChanged(dailyNotePath(vault, d), renderDaily(tracker, d)) }
    for (const id of ids) { await yieldLoop(); await writeIfChanged(ticketNotePath(vault, id), renderTicket(tracker, id)) }
  }

  /** Write the notes now; resolves when they are on disk and never rejects. Flushes run one at a time, in order. */
  const flushNow = () => {
    clearTimeout(timer)
    timer = undefined
    queue = queue.then(writeAll).catch(warn)
    return queue
  }

  /**
   * Turn stops and disposals arrive in bursts (every subagent and background session ends one); rewriting 100+ notes for each of
   * them blocked the host for seconds, which showed as the UI's "Reconnecting". They now coalesce into one trailing write.
   */
  const flush = () => {
    if (timer !== undefined) return
    timer = setTimeout(() => { timer = undefined; void flushNow() }, flushDelayMs)
    timer.unref?.()
  }

  const register = (agent) => {
    try {
      if (!agent?.id || !agent.session) return
      ids.set(agent.session, agent.id)
      let title = ''
      try { title = ctx.get?.('sessionTitle')?.get(agent.session)?.title ?? '' } catch { /* optional */ }
      tracker.meta(agent.id, { cwd: agent.session?.header?.cwd ?? '', title })
    } catch { /* never throws */ }
  }

  ctx.on('agent/created', ({ agent }) => register(agent))
  ctx.on('session/event', (session, event) => {
    try {
      const id = session && ids.get(session)
      if (!id) return
      syncLinks()
      tracker.observe(id, event)
    } catch { /* an odd event must never reach the host */ }
  })
  ctx.on('agent/turn-stopping', () => { syncLinks(); flush() })
  ctx.on('agent/disposed', () => { syncLinks(); flush() })

  return { tracker, ledger, flush, flushNow }
}
