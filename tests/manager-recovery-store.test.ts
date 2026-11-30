import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ManagerRecoveryStore } from '../packages/cli/src/cli/manager-recovery-store.js'
import { ManagerSessionResumeGrants } from '../packages/cli/src/cli/manager-session-resume.js'

afterEach(() => vi.useRealTimers())

it('restores the same browser after a new owner starts without storing its cookie secret', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'cordisx-web-recovery-'))
  try {
    const first = new ManagerRecoveryStore(directory, 'codex')
    first.setPort(43210)
    const oldOwner = new ManagerSessionResumeGrants(false, first)
    const issued = oldOwner.issue('a'.repeat(64))
    const cookie = issued.cookie.split(';')[0]!
    const secret = cookie.split('=')[1]!
    const file = path.join(directory, 'web-recovery.json')
    expect(readFileSync(file, 'utf8')).not.toContain(secret)
    expect(readFileSync(file, 'utf8')).not.toContain('a'.repeat(64))
    expect(statSync(file).mode & 0o777).toBe(0o600)
    oldOwner.close(true)

    const second = new ManagerRecoveryStore(directory, 'codex')
    expect(second.port).toBe(43210)
    const newOwner = new ManagerSessionResumeGrants(false, second)
    expect(await newOwner.claim(issued.id, 'cordisx_manager_resume=' + 'b'.repeat(64))).toBe('denied')
    expect(await newOwner.claim(issued.id, cookie)).toBe('accepted')
    expect(await newOwner.claim(issued.id, cookie)).toBe('denied')
    newOwner.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('restores a browser after a long outage, but not after revocation or an origin change', async () => {
  vi.useFakeTimers()
  const directory = mkdtempSync(path.join(os.tmpdir(), 'cordisx-web-recovery-'))
  try {
    const storage = new ManagerRecoveryStore(directory, 'codex', 'https://one.example')
    const owner = new ManagerSessionResumeGrants(true, storage)
    const revoked = owner.issue('a'.repeat(64))
    owner.revoke('a'.repeat(64))
    const retained = owner.issue('b'.repeat(64))
    owner.close(true)
    await vi.advanceTimersByTimeAsync(365 * 24 * 60 * 60_000)
    const restored = new ManagerSessionResumeGrants(
      true,
      new ManagerRecoveryStore(directory, 'codex', 'https://one.example'),
    )
    expect(await restored.claim(revoked.id, revoked.cookie.split(';')[0])).toBe('denied')
    expect(await restored.claim(retained.id, retained.cookie.split(';')[0])).toBe('accepted')
    restored.close()
    const current = new ManagerSessionResumeGrants(
      true,
      new ManagerRecoveryStore(directory, 'codex', 'https://one.example'),
    )
    current.issue('c'.repeat(64))
    current.close(true)
    const changed = new ManagerRecoveryStore(directory, 'codex', 'https://two.example')
    expect(changed.grants()).toEqual([])
    expect(new ManagerRecoveryStore(directory, 'codex', 'https://one.example').grants()).toEqual([])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
