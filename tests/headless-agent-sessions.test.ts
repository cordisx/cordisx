import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { headlessAgentSessions } from '../packages/cli/src/launcher/headless-agent-sessions.js'
import { SessionEventLog } from '../packages/cli/src/launcher/session-event-log.js'

async function makeFixture(options?: {
  executionGuard?: (op: string, args: Record<string, unknown>, meta?: unknown) => Promise<unknown>
  toolsAvailable?: boolean
}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cx-headless-sessions-'))
  const events = new SessionEventLog({
    subscribeSessionEvents: () => () => {},
    respondSessionRequest: async () => ({ status: 'expired' }),
  })
  const nativeRequest = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'thread/list') {
      return {
        data: [
          { id: 'local-peer', status: { type: 'idle' } },
          { id: 'channel-target', status: { type: 'idle' } },
        ],
      }
    }
    if (method === 'thread/read') {
      return {
        thread: {
          id: params.threadId,
          modelProvider: 'openai',
          status: { type: 'idle' },
        },
      }
    }
    if (method === 'thread/turns/list') {
      return { data: [] }
    }
    if (method === 'turn/start') {
      return { turn: { id: 'turn-started-1' } }
    }
    return {}
  })
  const channelCall = vi.fn(async () => ({ status: 'rejected', reason: 'channel-session-authority-unavailable' }))
  const executionGuard = vi.fn(
    options?.executionGuard
      ?? (async (_op: string, args: Record<string, unknown>, meta?: unknown) => {
        const m = meta && typeof meta === 'object' ? meta as Record<string, unknown> : {}
        if (m['cordisx/channelContext'] !== undefined || args.sessionId === 'channel-target') {
          return { status: 'rejected', code: 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE' }
        }
        return undefined
      }),
  )
  const sessions = headlessAgentSessions({
    appId: 'codex',
    home,
    profile: 'default',
    configPath: path.join(home, 'config.json'),
    environment: {},
    execution: {} as never,
    configuration: { prepare: async (_m: string, p: Record<string, unknown>) => p } as never,
    events,
    nativeRequest,
    catalog: async () => [],
    native: () => undefined,
    tools: () => (options?.toolsAvailable === false ? undefined : { executionGuard, call: channelCall }) as never,
    closed: () => false,
  })
  return {
    sessions,
    nativeRequest,
    executionGuard,
    channelCall,
    async close() {
      await sessions.close()
      events.close()
      await rm(home, { recursive: true, force: true })
    },
  }
}

it('allows an ordinary local Codex thread to list, read, and send (including plain-string input) via unified session MCP', async () => {
  const f = await makeFixture({ toolsAvailable: false })
  try {
    const meta = { 'openai/threadId': 'local-caller', 'openai/turnId': 'turn-1' }
    const listed = await f.sessions.call('unified-session:list', { runtime: 'codex' }, meta)
    expect(listed).toMatchObject({ status: 'observed' })
    const read = await f.sessions.call(
      'unified-session:read',
      { runtime: 'codex', sessionId: 'local-peer', view: 'thread' },
      meta,
    )
    expect(read).toMatchObject({ status: 'observed', runtime: 'codex', sessionId: 'local-peer' })
    const sent = await f.sessions.call(
      'unified-session:send',
      {
        runtime: 'codex',
        sessionId: 'local-peer',
        operationId: 'op-local-report-1',
        mode: 'start',
        params: { input: 'Report from child task' },
      },
      meta,
    )
    expect(sent).toMatchObject({
      status: 'accepted',
      runtime: 'codex',
      sessionId: 'local-peer',
      turnId: 'turn-started-1',
      origin: 'agent-delegated',
    })
  } finally {
    await f.close()
  }
})

it('hides and blocks Channel-bound targets from ordinary local threads while keeping Channel continuation fences', async () => {
  const f = await makeFixture()
  try {
    const meta = { 'openai/threadId': 'local-caller', 'openai/turnId': 'turn-1' }
    const listed = await f.sessions.call('unified-session:list', { runtime: 'codex' }, meta) as {
      data?: { id: string }[]
    }
    expect(listed.data?.map(item => item.id)).toEqual(['local-peer'])
    const blocked = await f.sessions.call(
      'unified-session:send',
      {
        runtime: 'codex',
        sessionId: 'channel-target',
        operationId: 'op-blocked-1',
        mode: 'start',
        params: { input: 'should be blocked' },
      },
      meta,
    )
    expect(blocked).toMatchObject({ status: 'rejected', reason: 'channel-session-authority-unavailable' })
    expect(f.nativeRequest).not.toHaveBeenCalledWith('turn/start', expect.anything())
  } finally {
    await f.close()
  }
})

it('preserves a Channel continuation fence and rejects forged channelContext or missing caller identity', async () => {
  const fenced = await makeFixture({
    executionGuard: async () => ({ status: 'rejected', code: 'CONTINUATION_PENDING' }),
  })
  const noChannel = await makeFixture({ toolsAvailable: false })
  try {
    expect(
      await fenced.sessions.call('unified-session:create', { runtime: 'codex' }, { 'cordisx/channelContext': 'token' }),
    ).toMatchObject({ status: 'rejected', code: 'CONTINUATION_PENDING' })

    expect(
      await noChannel.sessions.call('unified-session:read', { runtime: 'codex', view: 'thread' }, {
        'cordisx/channelContext': 'forged',
      }),
    ).toMatchObject({ status: 'rejected', code: 'CHANNEL_CONTEXT_UNAVAILABLE' })

    expect(
      await noChannel.sessions.call('unified-session:read', { runtime: 'codex', view: 'thread' }, {}),
    ).toMatchObject({ status: 'rejected', reason: 'session-source-unavailable' })
  } finally {
    await fenced.close()
    await noChannel.close()
  }
})
