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
