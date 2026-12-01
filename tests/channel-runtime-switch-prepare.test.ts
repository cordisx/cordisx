import { expect, it, vi } from 'vitest'
import { prepareChannelRuntimeDestination } from '../packages/cli/src/launcher/channel-runtime-switch-prepare.js'

it.each(['codex', 'agy'] as const)(
  'treats an unexpected %s destination preparation failure as an uncertain effect',
  async runtime => {
    const native = {
      validateTaskConfiguration: async () => {},
      continuationConfiguration: async () => ({ cwd: '/project', execution: {} }),
    }
    const input = {
      configuration: { prepareProject: async () => ({ cwd: '/project' }) },
      execution: { defaults: async () => ({ settings: {} }) },
      bridge: () => ({
        prepareChannelSession: async () => {
          throw new Error('disconnected')
        },
      }),
    }
    const external = {
      prepareSwitch: vi.fn(async () => {
        throw new Error('disconnected')
      }),
    }
    const result = await prepareChannelRuntimeDestination(native as never, input as never, external as never, {
      operationId: 'channel:switch',
      sourceSessionId: 'source',
      selection: { runtime, providerId: 'provider', model: 'model', projectId: 'project' },
      store: { snapshot: () => ({}) } as never,
      current: () => true,
      signal: new AbortController().signal,
    })
    expect(result).toEqual({ state: 'unknown', code: 'TARGET_CONFIGURATION_UNCONFIRMED' })
    expect(external.prepareSwitch).toHaveBeenCalledTimes(runtime === 'agy' ? 1 : 0)
  },
)

it('passes full access only from explicit settings and stops when those settings change', async () => {
  let defaults: Record<string, unknown> = { execution: 'full-access', approval: 'never', networkAccess: true }
  const bridge = {
    prepareChannelSession: vi.fn(async (request: Record<string, unknown>, allowed: () => Promise<boolean>) => {
      expect(request.fullAccessProject).toBe(true)
      expect(await allowed()).toBe(true)
      defaults = { execution: 'workspace-write' }
      expect(await allowed()).toBe(false)
      return { state: 'unknown', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED', sessionId: 'target' }
    }),
  }
  const result = await prepareChannelRuntimeDestination(
    {
      validateTaskConfiguration: async () => {},
    } as never,
    {
      configuration: { prepareProject: async () => ({ cwd: '/project' }) },
      execution: { defaults: async () => ({ settings: defaults }) },
      bridge: () => bridge,
    } as never,
    undefined,
    {
      operationId: 'channel:switch',
      sourceSessionId: 'cx-acp-00000000-0000-4000-8000-000000000001',
      selection: { runtime: 'codex', providerId: 'provider', model: 'model', projectId: 'project' },
      store: { snapshot: () => ({}) } as never,
      current: () => true,
      signal: new AbortController().signal,
    },
  )
  expect(result).toMatchObject({ state: 'unknown', sessionId: 'target' })
  expect(bridge.prepareChannelSession).toHaveBeenCalledOnce()
})
