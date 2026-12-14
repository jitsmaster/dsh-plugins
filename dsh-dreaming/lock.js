import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const defaultAlive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e?.code === 'EPERM' } }

/**
 * One dream at a time. A `.consolidate-lock` file holds the owner's PID; its mtime says when it was taken. A lock held by another live process
 * stays valid for ttlMs (an hour), after which it is reclaimed whatever the PID says (PID reuse must not deadlock). Write-then-verify, so two
 * processes that write at once cannot both win; consolidation is idempotent, so the rare lost race costs one round, not correctness.
 * A second acquire inside this process is refused while the first is held.
 */
export function createLock(dir, { now = Date.now, pid = process.pid, isAlive = defaultAlive, ttlMs = 3_600_000 } = {}) {
  const path = join(dir, '.consolidate-lock')
  let held = false
  return {
    path,
    tryAcquire() {
      if (held) return null
      try { mkdirSync(dir, { recursive: true }) } catch { return null }
      let owner
      try { owner = { mtime: statSync(path).mtimeMs, pid: Number(readFileSync(path, 'utf8').trim()) } } catch { owner = undefined }
      if (owner && now() - owner.mtime < ttlMs && owner.pid && owner.pid !== pid && isAlive(owner.pid)) return null
      try {
        writeFileSync(path, String(pid))
        if (readFileSync(path, 'utf8').trim() !== String(pid)) return null
      } catch { return null }
      held = true
      return {
        release() {
          held = false
          try { if (readFileSync(path, 'utf8').trim() === String(pid)) unlinkSync(path) } catch { /* already gone */ }
        },
      }
    },
  }
}
