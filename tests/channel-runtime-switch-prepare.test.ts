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

it('rechecks project-name authority before an external worker can create a session', async () => {
  let current = true
  const external = {
    prepareSwitch: vi.fn(async (args: { allowed: () => Promise<boolean> }) => {
      current = false
      expect(await args.allowed()).toBe(false)
      return { state: 'failed', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED' }
    }),
  }
  const result = await prepareChannelRuntimeDestination(
    { validateTaskConfiguration: async () => {} } as never,
    {
      configuration: { prepareProject: async () => ({ cwd: '/project' }) },
      execution: { defaults: async () => ({ settings: {} }) },
    } as never,
    external as never,
    {
      operationId: 'channel:switch',
      sourceSessionId: 'source',
      selection: { runtime: 'agy', providerId: 'provider', model: 'model', projectId: 'project' },
      store: { snapshot: () => ({}) } as never,
      current: () => true,
      projectCurrent: async () => current,
      signal: new AbortController().signal,
    },
  )
  expect(result).toMatchObject({ state: 'failed', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED' })
  expect(external.prepareSwitch).toHaveBeenCalledOnce()
})
