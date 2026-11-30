import { expect, it, vi } from 'vitest'
import { headlessAgentSessions } from '../packages/cli/src/launcher/headless-agent-sessions.js'

it('does not admit an unrelated local thread through the headless Channel MCP', async () => {
  const executionGuard = vi.fn(async () => undefined)
  const sessions = headlessAgentSessions({
    appId: 'codex',
    home: '/unused',
    profile: 'default',
    configPath: '/unused/config.json',
    environment: {},
    execution: {} as never,
    configuration: {} as never,
    events: {} as never,
    nativeRequest: async () => ({}),
    catalog: async () => [],
    native: () => undefined,
    tools: () => ({ executionGuard }) as never,
    closed: () => false,
  })
  try {
    expect(
      await sessions.call('unified-session:create', {
        runtime: 'codex',
        kind: 'task',
        operationId: 'id',
        params: { prompt: 'task' },
      }, { 'openai/threadId': 'unrelated', 'openai/turnId': 'turn' }),
    )
      .toMatchObject({ status: 'rejected', reason: 'channel-session-source-required' })
  } finally {
    await sessions.close()
  }
})

it('preserves a Channel continuation fence rather than treating it as session authorization', async () => {
  const sessions = headlessAgentSessions({
    appId: 'codex',
    home: '/unused',
    profile: 'default',
    configPath: '/unused/config.json',
    environment: {},
    execution: {} as never,
    configuration: {} as never,
    events: {} as never,
    nativeRequest: async () => ({}),
    catalog: async () => [],
    native: () => undefined,
    tools: () => ({ executionGuard: async () => ({ status: 'rejected', code: 'CONTINUATION_PENDING' }) }) as never,
    closed: () => false,
  })
  try {
    expect(await sessions.call('unified-session:create', { runtime: 'codex' }, { 'cordisx/channelContext': 'token' }))
      .toMatchObject({ status: 'rejected', code: 'CONTINUATION_PENDING' })
  } finally {
    await sessions.close()
  }
})
