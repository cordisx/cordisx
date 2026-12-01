import { expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { prepareChannelCodexSession } from '../packages/cli/src/launcher/agent-bridge-channel-prepare.js'
import { startAgentBridge } from '../packages/cli/src/launcher/agent-bridge.js'

const request = {
  operationId: 'channel:switch:operation',
  providerId: 'provider',
  model: 'model',
  projectId: 'project',
  execution: {},
}

it('creates an idle thread with the Channel tools and associates its project without a turn', async () => {
  const authority = {
    catalog: async () => [{ providerId: 'provider', models: [{ id: 'model' }] }],
    prepareProject: vi.fn(async () => ({ cwd: '/project' })),
    bindCreatedProject: vi.fn(async () => true),
    preparationTools: () => [{ name: 'tool' }],
    nativeRequest: vi.fn(async () => ({ thread: { id: 'target' }, modelProvider: 'provider', model: 'model' })),
  }
  const result = await prepareChannelCodexSession({
    authority: authority as never,
    request,
    allowed: async () => true,
    current: () => true,
    keyAvailable: async () => true,
  })
  expect(result).toEqual({ state: 'prepared', sessionId: 'target' })
  expect(authority.nativeRequest).toHaveBeenCalledOnce()
  expect(authority.nativeRequest.mock.calls[0]![0]).toBe('thread/start')
  expect(authority.bindCreatedProject).toHaveBeenCalledWith('target', 'project', expect.any(Function))
})

it('retains a created target as uncertain if authorization changes before association', async () => {
  let allowed = true
  const authority = {
    catalog: async () => [{ providerId: 'provider', models: [{ id: 'model' }] }],
    prepareProject: async () => ({ cwd: '/project' }),
    bindCreatedProject: vi.fn(async () => true),
    nativeRequest: vi.fn(async () => {
      allowed = false
      return { thread: { id: 'target' }, modelProvider: 'provider', model: 'model' }
    }),
  }
  const result = await prepareChannelCodexSession({
    authority: authority as never,
    request,
    allowed: async () => allowed,
    current: () => allowed,
    keyAvailable: async () => true,
  })
  expect(result).toEqual({ state: 'unknown', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED', sessionId: 'target' })
  expect(authority.bindCreatedProject).not.toHaveBeenCalled()
})

it('exposes the same idle preparation through the desktop bridge owner', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-switch-bridge-'))
  const authority = {
    catalog: async () => [{ providerId: 'provider', models: [{ id: 'model' }] }],
    prepareProject: async () => ({ cwd: '/project' }),
    bindCreatedProject: async () => true,
    nativeRequest: vi.fn(async () => ({ thread: { id: 'target' }, modelProvider: 'provider', model: 'model' })),
  }
  const bridge = await startAgentBridge({ cordisxHomeDir: root, codex: authority as never, providers: async () => [] })
  try {
    expect(await bridge.prepareChannelSession!(request, async () => true, () => true))
      .toEqual({ state: 'prepared', sessionId: 'target' })
    expect(authority.nativeRequest).toHaveBeenCalledOnce()
  } finally {
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})
