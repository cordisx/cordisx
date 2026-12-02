import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { openPluginManagementService } from '../packages/cli/src/management/service.js'
import {
  pluginManagementRpcPaths,
  startPluginManagementRpcServer,
} from '../packages/cli/src/launcher/management-rpc.js'
import { openManagerOwner } from '../packages/cli/src/cli/manager-owner.js'

const { identify } = vi.hoisted(() => ({ identify: vi.fn() }))
vi.mock('../packages/cli/src/cli/supervisor-state.js', async importOriginal => ({
  ...await importOriginal<typeof import('../packages/cli/src/cli/supervisor-state.js')>(),
  processIdentityStatus: identify,
}))

it('keeps checking the exact endpoint while avoiding repeat self-PID probes', async () => {
  identify.mockReset().mockResolvedValue('alive')
  const home = await mkdtemp(path.join(os.tmpdir(), 'cx-manager-owner-self-'))
  const configPath = path.join(home, 'config.json')
  await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })
  const service = await openPluginManagementService({ configPath, homeDir: home, appId: 'codex', profileId: 'default' })
  const rpc = await startPluginManagementRpcServer({
    homeDir: home,
    appId: 'codex',
    profileId: 'default',
    configPath,
    generation: 'owner-test',
    processStartedAt: 'self-start',
    service,
  })
  const stateFile = pluginManagementRpcPaths(home, 'codex', 'default').state
  const original = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
  try {
    const owner = await openManagerOwner('default', { CORDISX_HOME: home })
    expect(identify).toHaveBeenCalledTimes(1)
    expect(await owner.isCurrent()).toBe(true)
    expect(await owner.isCurrent()).toBe(true)
    await expect(owner.request({ kind: 'query' })).resolves.toBeDefined()
    expect(identify).toHaveBeenCalledTimes(1)

    // A record with the same token and generation but a changed PID or start
    // time must not inherit the in-process proof.
    for (
      const changed of [
        { ...original, pid: process.pid + 100_000 },
        { ...original, processStartedAt: 'different-start' },
        { ...original, configPath: path.join(home, 'other.json') },
      ]
    ) {
      await writeFile(stateFile, JSON.stringify(changed), { mode: 0o600 })
      expect(await owner.isCurrent()).toBe(false)
      await expect(owner.request({ kind: 'query' })).rejects.toThrow('MANAGER_OWNER_CHANGED')
    }
  } finally {
    await writeFile(stateFile, JSON.stringify(original), { mode: 0o600 })
    await rpc.close()
    service.close()
    await rm(home, { recursive: true, force: true })
  }
})

it('continues checking an external owner on every operation', async () => {
  identify.mockReset().mockResolvedValue('alive')
  const home = await mkdtemp(path.join(os.tmpdir(), 'cx-manager-owner-remote-'))
  const configPath = path.join(home, 'config.json')
  await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })
  const service = await openPluginManagementService({ configPath, homeDir: home, appId: 'codex', profileId: 'default' })
  const rpc = await startPluginManagementRpcServer({
    homeDir: home,
    appId: 'codex',
    profileId: 'default',
    configPath,
    generation: 'owner-test',
    processStartedAt: 'remote-start',
    service,
  })
  const stateFile = pluginManagementRpcPaths(home, 'codex', 'default').state
  const original = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
  try {
    await writeFile(stateFile, JSON.stringify({ ...original, pid: process.pid + 100_000 }), { mode: 0o600 })
    const owner = await openManagerOwner('default', { CORDISX_HOME: home })
    expect(await owner.isCurrent()).toBe(true)
    expect(await owner.isCurrent()).toBe(true)
    expect(identify).toHaveBeenCalledTimes(3)
    identify.mockResolvedValueOnce('dead')
    expect(await owner.isCurrent()).toBe(false)
  } finally {
    await writeFile(stateFile, JSON.stringify(original), { mode: 0o600 })
    await rpc.close()
    service.close()
    await rm(home, { recursive: true, force: true })
  }
})
