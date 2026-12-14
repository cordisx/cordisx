import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { retireCompletedSupervisorShutdown } from '../packages/cli/src/cli/completed-supervisor-shutdown.js'
import {
  processStartIdentity,
  readSupervisorState,
  supervisorPaths,
  type SupervisorState,
  writeSupervisorState,
} from '../packages/cli/src/cli/supervisor-state.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function fixture(patch: Partial<SupervisorState> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'completed-supervisor-'))
  roots.push(root)
  const paths = supervisorPaths(root, 'codex', 'default')
  const state: SupervisorState = {
    schemaVersion: 1,
    mode: 'service',
    appId: 'codex',
    profileId: 'default',
    phase: 'stopping',
    serviceCleanup: 'completed',
    pid: process.pid,
    processStartedAt: 'Mon Jan  1 00:00:00 2001',
    instanceToken: 'a'.repeat(32),
    createdAt: new Date().toISOString(),
    version: 'test',
    effectiveConfig: 'config',
    ...patch,
  }
  await writeSupervisorState(paths, state)
  return { paths, state }
}
it('retires a completed shutdown whose exact owner is dead, allowing a new generation', async () => {
  const f = await fixture()
  expect(await retireCompletedSupervisorShutdown(f.paths, f.state)).toBe(true)
  expect(await readSupervisorState(f.paths)).toBeUndefined()
})
it.each(['pending', 'failed', undefined] as const)(
  'keeps a shutdown without completed cleanup (%s)',
  async serviceCleanup => {
    const f = await fixture()
    const state = { ...f.state }
    if (serviceCleanup === undefined) delete state.serviceCleanup
    else state.serviceCleanup = serviceCleanup
    await writeSupervisorState(f.paths, state)
    expect(await retireCompletedSupervisorShutdown(f.paths, state)).toBe(false)
    expect(await readSupervisorState(f.paths)).toEqual(state)
  },
)
it('does not delete or signal a still-live service owner', async () => {
  const f = await fixture({ processStartedAt: (await processStartIdentity(process.pid))! })
  expect(await retireCompletedSupervisorShutdown(f.paths, f.state)).toBe(false)
  expect(await readSupervisorState(f.paths)).toEqual(f.state)
})
it('retains a live Host even when the supervisor exited', async () => {
  const f = await fixture({ hostPid: process.pid, hostProcessStartedAt: (await processStartIdentity(process.pid))! })
  expect(await retireCompletedSupervisorShutdown(f.paths, f.state)).toBe(false)
  expect(await readSupervisorState(f.paths)).toEqual(f.state)
})
it('fails closed when process identity cannot be verified', async () => {
  const f = await fixture({ processStartedAt: 'unsupported locale' })
  await expect(retireCompletedSupervisorShutdown(f.paths, f.state)).rejects.toThrow('unable to verify')
  expect(await readSupervisorState(f.paths)).toEqual(f.state)
})
it('does not remove a replacement generation', async () => {
  const f = await fixture()
  const next = { ...f.state, instanceToken: 'b'.repeat(32) }
  await writeSupervisorState(f.paths, next)
  await expect(retireCompletedSupervisorShutdown(f.paths, f.state)).rejects.toThrow('owner changed')
  expect(await readSupervisorState(f.paths)).toEqual(next)
})

it.each([{ hostPid: process.pid }, { hostProcessStartedAt: 'Mon Jan  1 00:00:00 2001' }])(
  'retains incomplete Host identity instead of treating it as dead',
  async patch => {
    const f = await fixture(patch)
    await expect(retireCompletedSupervisorShutdown(f.paths, f.state)).rejects.toThrow('incomplete')
    expect(await readSupervisorState(f.paths)).toEqual(f.state)
  },
)
