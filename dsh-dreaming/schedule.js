const DEFAULTS = { idleMs: 60_000, recheckMs: 3_600_000, retryMs: 1_800_000, staleMs: 600_000 }
const realTimer = (fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h }

/**
 * Idle scheduler ("dolphin" dreaming): starts one dream when no session has had a model call in flight or any activity for `idleMs`,
 * and aborts the dream's model call the moment a session becomes busy again. An aborted try costs nothing against the cooldown.
 * A call in flight is marked by agent/pre-step and ended by its assistant message, turn end or disposal; a mark older than `staleMs` is dropped (a lost end must not block dreaming forever).
 * After a finished (or skipped-by-gates) dream the next try waits `recheckMs`, after a failure `retryMs`.
 * tick() answers: 'off' | 'running' | 'cooldown' | 'busy' | 'not-idle' | 'ran' | 'aborted' | 'failed'.
 */
export function createIdleScheduler({
  run, enabled = () => true, now = Date.now, setTimer = realTimer, clearTimer = clearTimeout, log = () => {},
  idleMs = DEFAULTS.idleMs, recheckMs = DEFAULTS.recheckMs, retryMs = DEFAULTS.retryMs, staleMs = DEFAULTS.staleMs,
} = {}) {
  const inFlight = new Map() // id -> start time
  let lastActivity = now()
  let nextAllowed = 0
  let controller = null
  let timer = null
  const on = () => { try { return enabled() === true } catch { return false } }
  // idleMs may be a function, so a setting saved at runtime (/dream auto idle) applies without a restart.
  const idle = () => { const v = typeof idleMs === 'function' ? idleMs() : idleMs; return Number.isFinite(v) && v > 0 ? v : DEFAULTS.idleMs }

  function arm(ms) {
    if (timer) { clearTimer(timer); timer = null }
    if (!on()) return
    timer = setTimer(() => { timer = null; return tick() }, Math.max(0, ms))
  }
  const remainingIdle = () => Math.max(0, idle() - (now() - lastActivity))

  /** Any session activity: restarts the idle clock and stops a dream that is thinking. */
  function busyNow() {
    lastActivity = now()
    if (controller) controller.abort()
    arm(idle())
  }

  async function tick() {
    if (!on()) return 'off'
    if (controller) return 'running'
    const t = now()
    for (const [id, at] of [...inFlight]) if (t - at > staleMs) inFlight.delete(id)
    if (t < nextAllowed) { arm(nextAllowed - t); return 'cooldown' }
    if (inFlight.size > 0) { arm(idle()); return 'busy' }
    if (t - lastActivity < idle()) { arm(remainingIdle()); return 'not-idle' }
    const mine = new AbortController()
    controller = mine
    try {
      await run({ signal: mine.signal })
      if (mine.signal.aborted) { arm(idle()); return 'aborted' }
      nextAllowed = now() + recheckMs
      arm(recheckMs)
      return 'ran'
    } catch {
      if (mine.signal.aborted) { arm(idle()); return 'aborted' }
      nextAllowed = now() + retryMs
      try { log('dreaming: automatic dream failed; trying again later') } catch { /* never throws */ }
      arm(retryMs)
      return 'failed'
    } finally {
      if (controller === mine) controller = null
    }
  }

  return {
    tick,
    /** Re-arms after the setting was switched on. */
    poke() { arm(remainingIdle()) },
    noteActivity() { busyNow() },
    noteStart(id = 'unknown') { inFlight.set(String(id), now()); busyNow() },
    noteEnd(id = 'unknown') { inFlight.delete(String(id)); lastActivity = now(); arm(idle()) },
    stop() { if (timer) { clearTimer(timer); timer = null } controller?.abort() },
  }
}

const safe = (fn) => { try { return fn() } catch { /* a scheduler problem must never reach the host */ } }

/** Feeds the scheduler from the host events other plugins already use (see dsh-hooks-tts/status.js). */
export function installIdleScheduler(ctx, sched) {
  const idOf = (p) => p?.agent?.id ?? p?.id
  ctx.on('agent/pre-step', async (payload, next) => { safe(() => sched.noteStart(idOf(payload))); return next() })
  ctx.on('agent/turn-stopping', (payload) => { safe(() => sched.noteEnd(idOf(payload))) })
  ctx.on('agent/disposed', (payload) => { safe(() => sched.noteEnd(idOf(payload))) })
  ctx.on('session/event', (session, event) => {
    safe(() => {
      if (event?.type === 'assistant/message') sched.noteEnd(session?.header?.id)
      else if (event?.type === 'user/message') sched.noteActivity()
    })
  })
  ctx.on('tools/post-execute', async (exec, result, next) => { safe(() => sched.noteActivity()); return next() })
}
