import { expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  channelAutoCreateProjectExecution,
  prepareChannelCodexSession,
} from '../packages/cli/src/launcher/agent-bridge-channel-prepare.js'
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

it('preserves explicitly authorized full access while confirming project and native readback', async () => {
  const nativeRequest = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({
    thread: { id: 'target' },
    cwd: '/project',
    modelProvider: 'provider',
    model: 'model',
    sandbox: { type: 'dangerFullAccess' },
    activePermissionProfile: null,
    approvalPolicy: 'never',
  }))
  const authority = {
    catalog: async () => [{ providerId: 'provider', models: [{ id: 'model' }] }],
    prepareProject: async () => ({
      cwd: '/project',
      runtimeWorkspaceRoots: ['/project'],
      permissions: null,
      sandbox: 'workspace-write',
      config: { 'sandbox_workspace_write.network_access': false },
    }),
    bindCreatedProject: vi.fn(async () => true),
    nativeRequest,
  }
  const fullRequest = {
    ...request,
    fullAccessProject: true as const,
    execution: { execution: 'full-access' as const, approval: 'never' as const, networkAccess: true },
  }
  const run = () =>
    prepareChannelCodexSession({
      authority: authority as never,
      request: fullRequest,
      allowed: async () => true,
      current: () => true,
      keyAvailable: async () => true,
    })
  expect(await run()).toEqual({ state: 'prepared', sessionId: 'target' })
  expect(nativeRequest.mock.calls[0]![1]).toMatchObject({
    cwd: '/project',
    sandbox: 'danger-full-access',
    approvalPolicy: 'never',
    config: { 'sandbox_workspace_write.network_access': true },
  })
  expect(authority.bindCreatedProject).toHaveBeenCalledWith('target', 'project', expect.any(Function), true)
  nativeRequest.mockResolvedValueOnce({
    thread: { id: 'target' },
    cwd: '/project',
    modelProvider: 'provider',
    model: 'model',
    sandbox: { type: 'workspaceWrite' },
    activePermissionProfile: null,
    approvalPolicy: 'never',
  })
  expect(await run()).toMatchObject({ state: 'unknown', code: 'NATIVE_CONFIGURATION_UNCONFIRMED' })
  nativeRequest.mockResolvedValueOnce({
    thread: { id: 'target' },
    cwd: '/project',
    modelProvider: 'provider',
    model: 'model',
    sandbox: { type: 'dangerFullAccess' },
    activePermissionProfile: { id: 'named' },
    approvalPolicy: 'never',
  })
  expect(await run()).toMatchObject({ state: 'unknown', code: 'NATIVE_CONFIGURATION_UNCONFIRMED' })
  expect(authority.bindCreatedProject).toHaveBeenCalledTimes(1)
  const unsupported = await prepareChannelCodexSession({
    authority: authority as never,
    request: { ...fullRequest, execution: { ...fullRequest.execution, networkAccess: false } },
    allowed: async () => true,
    current: () => true,
    keyAvailable: async () => true,
  })
  expect(unsupported.state).toBe('failed')
  expect(nativeRequest).toHaveBeenCalledTimes(3)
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

it('preserves full-access and networkAccess when auto-creating a project-bound Codex thread', () => {
  const projectStart = {
    cwd: '/project',
    sandbox: 'workspace-write',
    config: { 'sandbox_workspace_write.network_access': false, 'sandbox_workspace_write.writable_roots': ['/project'] },
  }
  const full = channelAutoCreateProjectExecution(
    { sandbox: 'danger-full-access', config: { 'sandbox_workspace_write.network_access': true } },
    projectStart,
    'project-1',
    { execution: 'full-access', approval: 'never', networkAccess: true },
    undefined,
  )
  expect(full).toEqual({
    fullAccessProject: true,
    startOverride: { sandbox: 'danger-full-access', config: { 'sandbox_workspace_write.network_access': true } },
  })

  const netOnly = channelAutoCreateProjectExecution(
    { sandbox: 'workspace-write', config: {} },
    projectStart,
    'project-1',
    { execution: 'workspace-write', networkAccess: true },
    undefined,
  )
  expect(netOnly).toEqual({
    fullAccessProject: false,
    startOverride: {
      config: {
        'sandbox_workspace_write.writable_roots': ['/project'],
        'sandbox_workspace_write.network_access': true,
      },
    },
  })

  const restricted = channelAutoCreateProjectExecution(
    { sandbox: 'workspace-write', config: {} },
    projectStart,
    'project-1',
    { execution: 'workspace-write', networkAccess: false },
    undefined,
  )
  expect(restricted).toEqual({ fullAccessProject: false, startOverride: {} })
})
