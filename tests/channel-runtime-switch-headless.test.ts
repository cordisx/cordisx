import { expect, it, vi } from 'vitest'
import { startHeadlessCodexBackend } from '../packages/cli/src/launcher/headless-codex-backend.js'

it('exposes idle target preparation through the headless Codex backend without a business turn', async () => {
  const request = vi.fn(async (method: string) => {
    if (method === 'model/list') return { data: [{ id: 'model', model: 'model', hidden: false, isDefault: true }] }
    if (method === 'thread/start') return { thread: { id: 'target' }, modelProvider: 'openai', model: 'model' }
    throw new Error(`unexpected ${method}`)
  })
  const bind = vi.fn(async () => true)
  const backend = await startHeadlessCodexBackend({
    codexExecutable: '/codex',
    codexHome: '/login',
    home: '/user',
    onRequest: () => ({}),
    environment: {},
    declaredProviders: [{
      providerId: 'openai',
      pluginId: 'codex',
      models: [{ id: 'model', label: 'Model', aliases: [] }],
      defaultModelId: 'model',
    }],
    preparationTools: () => [{ name: 'channel-tool' }],
    prepareProject: async () => ({ cwd: '/project' }),
    bindCreatedProject: bind,
    startServer: async () => ({ request, subscribeRequests: () => () => {}, close: async () => {} }) as never,
  })
  try {
    expect(
      await backend.prepareChannelSession(
        {
          operationId: 'channel:runtime-switch:test',
          providerId: 'openai',
          model: 'model',
          projectId: 'project',
          execution: {},
        },
        async () => true,
        () => true,
      ),
    ).toEqual({ state: 'prepared', sessionId: 'target' })
    expect(request.mock.calls.filter(([method]) => method === 'thread/start')).toHaveLength(1)
    expect(request.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(0)
    expect(bind).toHaveBeenCalledWith('target', 'project', expect.any(Function))
  } finally {
    await backend.close()
  }
})
