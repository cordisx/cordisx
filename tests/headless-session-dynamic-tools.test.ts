import { expect, it, vi } from 'vitest'
import {
  HEADLESS_SESSION_TOOLS,
  headlessSessionToolCall,
} from '../packages/cli/src/launcher/headless-session-dynamic-tools.js'

it('forwards only known headless tools using native thread and turn identity', async () => {
  const names = HEADLESS_SESSION_TOOLS.map(tool => tool.name)
  expect(names).toContain('cordisx_session_create')
  expect(names).toContain('cordisx_session_requests')
  expect(names).toContain('cordisx_skill_read')
  expect(names).toContain('channel_runtime_switch')
  expect(names).toContain('channel_runtime_switch_status')
  expect(names).toContain('channel_runtime_switch_history')
  const call = vi.fn(async () => ({ status: 'started', sessionId: 'fixture' }))
  const args = { runtime: 'dsh', kind: 'task', operationId: 'fixture', params: { prompt: 'task' } }
  const result = await headlessSessionToolCall({
    tool: 'cordisx_session_create',
    threadId: 'source',
    turnId: 'turn',
    arguments: args,
  }, call)
  expect(result).toMatchObject({ success: true })
  expect(call).toHaveBeenCalledExactlyOnceWith('unified-session:create', args, {
    'x-codex-turn-metadata': JSON.stringify({ thread_id: 'source', turn_id: 'turn' }),
  })
  expect(
    await headlessSessionToolCall({
      tool: 'cordisx_session_create',
      threadId: 'source',
      arguments: args,
    }, call),
  ).toMatchObject({ success: false })
  expect(await headlessSessionToolCall({ tool: 'unknown', threadId: 'source', turnId: 'turn' }, call)).toBeUndefined()
  const skill = await headlessSessionToolCall({
    tool: 'cordisx_skill_read',
    threadId: 'source',
    turnId: 'turn',
    arguments: { skill: 'cordisx', path: 'references/sessions.md' },
  }, call)
  expect(JSON.stringify(skill)).toContain('Unified session operations')
})

it('routes only the Channel switch tools with the native turn identity', async () => {
  const sessions = vi.fn(async () => ({ status: 'unavailable' }))
  const channel = vi.fn(async () => ({ status: 'accepted', state: 'queued' }))
  const args = { settings: { runtime: 'agy', model: 'Gemini Neon' }, summary: 'continue task' }
  const request = { tool: 'channel_runtime_switch', threadId: 'source', turnId: 'turn', arguments: args }
  expect(await headlessSessionToolCall(request, sessions, channel)).toMatchObject({ success: true })
  expect(channel).toHaveBeenCalledExactlyOnceWith('runtime-switch', args, {
    'x-codex-turn-metadata': JSON.stringify({ thread_id: 'source', turn_id: 'turn' }),
  })
  expect(sessions).not.toHaveBeenCalled()
  expect(await headlessSessionToolCall({ ...request, turnId: undefined }, sessions, channel))
    .toMatchObject({ success: false })
  expect(await headlessSessionToolCall({ ...request, namespace: 'other' }, sessions, channel))
    .toMatchObject({ success: false })
  expect(await headlessSessionToolCall(request, sessions)).toMatchObject({ success: false })
  expect(channel).toHaveBeenCalledOnce()
  channel.mockResolvedValueOnce({ status: 'ok', entries: [] } as never)
  expect(
    await headlessSessionToolCall(
      {
        ...request,
        tool: 'channel_runtime_switch_history',
        arguments: { limit: 8 },
      },
      sessions,
      channel,
    ),
  ).toMatchObject({ success: true })
  expect(channel).toHaveBeenLastCalledWith('runtime-switch-history', { limit: 8 }, {
    'x-codex-turn-metadata': JSON.stringify({ thread_id: 'source', turn_id: 'turn' }),
  })
})
