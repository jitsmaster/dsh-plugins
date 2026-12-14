import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, utimesSync } from 'node:fs'
import { createLock } from '../lock.js'
import { tempDir } from './fakes.mjs'

test('acquire writes the pid, a second acquire in the same lock is refused, release frees it', () => {
  const dir = tempDir()
  const lock = createLock(dir, { pid: 111 })
  const h = lock.tryAcquire()
  assert.ok(h)
  assert.equal(readFileSync(lock.path, 'utf8'), '111')
  assert.equal(lock.tryAcquire(), null)
  h.release()
  assert.equal(existsSync(lock.path), false)
  assert.ok(lock.tryAcquire())
})

test('a lock held by another live process is respected', () => {
  const dir = tempDir()
  const lock = createLock(dir, { pid: 111, isAlive: () => true })
  writeFileSync(lock.path, '222')
  assert.equal(lock.tryAcquire(), null)
  assert.equal(readFileSync(lock.path, 'utf8'), '222')
})

test('a lock whose owner is dead is reclaimed', () => {
  const dir = tempDir()
  const lock = createLock(dir, { pid: 111, isAlive: () => false })
  writeFileSync(lock.path, '222')
  assert.ok(lock.tryAcquire())
  assert.equal(readFileSync(lock.path, 'utf8'), '111')
})

test('a lock older than the TTL is reclaimed even when the pid looks alive (pid reuse)', () => {
  const dir = tempDir()
  const lock = createLock(dir, { pid: 111, isAlive: () => true, ttlMs: 1000 })
  writeFileSync(lock.path, '222')
  const old = new Date(Date.now() - 60_000)
  utimesSync(lock.path, old, old)
  assert.ok(lock.tryAcquire())
})

test('release never removes a lock another process has taken over', () => {
  const dir = tempDir()
  const lock = createLock(dir, { pid: 111 })
  const h = lock.tryAcquire()
  writeFileSync(lock.path, '333')
  h.release()
  assert.equal(readFileSync(lock.path, 'utf8'), '333')
})

test('an unusable directory means no lock, not a throw', () => {
  const dir = tempDir()
  const blocker = `${dir}/file`
  writeFileSync(blocker, 'x')
  assert.equal(createLock(`${blocker}/sub`).tryAcquire(), null)
})
