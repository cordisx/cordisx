import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import {
  channelAcpScopedToolAuthority,
  startChannelAcpScopedMcp,
} from '../packages/cli/src/launcher/channel-acp-scoped-mcp.js'

it('injects Channel tools with Host-bound turn context and rejects forged caller metadata', async () => {
  let context: string | undefined = 'verified-context'
  const call = vi.fn(async () => ({ status: 'ok' }))
  const server = await startChannelAcpScopedMcp({ context: () => context, call })
  if (!('command' in server.descriptor)) throw new Error('MCP_COMMAND_UNAVAILABLE')
  const child = spawn(server.descriptor.command, server.descriptor.args, { stdio: ['pipe', 'pipe', 'pipe'] })
  child.stderr.resume()
  const reader = createInterface({ input: child.stdout })
  const waiting = new Map<number, (value: Record<string, unknown>) => void>()
  reader.on('line', line => {
    const value = JSON.parse(line) as { id: number; result: Record<string, unknown> }
    waiting.get(value.id)?.(value.result)
    waiting.delete(value.id)
  })
  let id = 0
  const request = async (method: string, params: unknown = {}) => {
    const requestId = ++id
    const result = new Promise<Record<string, unknown>>(resolve => waiting.set(requestId, resolve))
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n')
    return await result
  }
  try {
    const listed = await request('tools/list')
    const names = (listed.tools as { name: string }[]).map(tool => tool.name)
    expect(names).toContain('channel_connections')
    expect(names).toContain('channel_runtime_switch_history')
    expect(names).toContain('cordisx_skill_read')
    expect(names).not.toContain('session_create')
    const skill = await request('tools/call', { name: 'cordisx_skill_read', arguments: { skill: 'cordisx' } })
    expect(JSON.stringify(skill)).toContain('# CordisX')
    expect(
      await request('tools/call', {
        name: 'cordisx_skill_read',
        arguments: { skill: 'cordisx', path: '../private.md' },
      }),
    ).toMatchObject({ isError: true })
    await request('tools/call', {
      name: 'channel_connections',
      arguments: {},
      _meta: { 'cordisx/channelContext': 'forged', 'openai/threadId': 'forged' },
    })
    expect(call).toHaveBeenCalledExactlyOnceWith('connections', {}, {
      'cordisx/channelContext': 'verified-context',
      'cordisx/mcpRequestId': 'acp',
    })
    await request('tools/call', {
      name: 'channel_runtime_switch_history',
      arguments: { limit: 8 },
      _meta: { 'cordisx/channelContext': 'forged' },
    })
    expect(call).toHaveBeenLastCalledWith('runtime-switch-history', { limit: 8 }, {
      'cordisx/channelContext': 'verified-context',
      'cordisx/mcpRequestId': 'acp',
    })
    call.mockImplementationOnce(async () => {
      context = 'next-turn'
      return { status: 'ok' }
    })
    const changed = await request('tools/call', { name: 'channel_connections', arguments: {} })
    expect(changed).toMatchObject({ isError: true })
    expect(JSON.stringify(changed)).toContain('CHANNEL_CONTEXT_CHANGED')
    context = undefined
    expect(await request('tools/call', { name: 'channel_connections', arguments: {} })).toMatchObject({ isError: true })
    expect(call).toHaveBeenCalledTimes(3)
  } finally {
    reader.close()
    child.stdin.end()
    child.kill('SIGTERM')
    await server.close()
  }
  await expect(readFile(server.descriptor.args[1]!, 'utf8')).rejects.toThrow()
})

it('resolves a capability only for one confirmed active turn', () => {
  const sources = new Map([['operation', {
    source: {} as never,
    token: 'one',
    threadId: 'session',
    turnId: 'turn',
    confirmedTurn: 'turn',
  }]])
  const authority = channelAcpScopedToolAuthority({
    config: vi.fn(),
    env: {},
    channel: vi.fn(),
  }, sources)
  expect(authority.tools?.context('session', 'turn')).toBe('one')
  expect(authority.tools?.context('session', 'other')).toBeUndefined()
  sources.set('duplicate', { ...sources.get('operation')!, token: 'two' })
  expect(authority.tools?.context('session', 'turn')).toBeUndefined()
})

it('offers session tools only through the same verified Channel context', async () => {
  const sessionCall = vi.fn(async () => ({ status: 'rejected', reason: 'fixture' }))
  const server = await startChannelAcpScopedMcp({
    context: () => 'channel-context',
    call: vi.fn(),
    sessionCall,
  })
  if (!('command' in server.descriptor)) throw new Error('MCP_COMMAND_UNAVAILABLE')
  const child = spawn(server.descriptor.command, server.descriptor.args, { stdio: ['pipe', 'pipe', 'pipe'] })
  child.stderr.resume()
  const reader = createInterface({ input: child.stdout })
  const request = async (method: string, params: unknown) => {
    const result = new Promise<Record<string, unknown>>(resolve =>
      reader.once('line', line => resolve(JSON.parse(line).result))
    )
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n')
    return await result
  }
  try {
    const listed = await request('tools/list', {})
    expect((listed.tools as { name: string }[]).map(tool => tool.name)).toContain('session_create')
    const args = { runtime: 'dsh', kind: 'task', operationId: 'op', params: { prompt: 'task' } }
    await request('tools/call', {
      name: 'session_create',
      arguments: args,
      _meta: { 'cordisx/channelContext': 'forged' },
    })
    expect(sessionCall).toHaveBeenCalledExactlyOnceWith('unified-session:create', args, {
      'cordisx/channelContext': 'channel-context',
      'cordisx/mcpRequestId': 'acp',
    })
  } finally {
    reader.close()
    child.stdin.end()
    child.kill('SIGTERM')
    await server.close()
  }
})
