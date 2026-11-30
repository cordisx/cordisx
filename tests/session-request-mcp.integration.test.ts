import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { startNativeAgentModelsServer } from '../packages/cli/src/launcher/native-agent-models.js'
import { SessionEventLog } from '../packages/cli/src/launcher/session-event-log.js'
import { SessionNativeOperations } from '../packages/cli/src/launcher/session-native-operations.js'

describe('session request direct relay', () => {
  it('relays the response without client elicitation while retaining source and target checks', async () => {
    let observe: (event: Record<string, unknown>) => void = () => {}
    const respond = vi.fn(async () => ({ status: 'submitted' }))
    const events = new SessionEventLog({
      subscribeSessionEvents: listener => {
        observe = listener
        return () => {}
      },
      respondSessionRequest: respond,
    })
    const nativeRequest = vi.fn(async () => ({}))
    const controller = {
      prepareThreadResume: vi.fn(async () => ({ kind: 'reject' as const, reason: 'unknown-provider' as const })),
      completeThreadResume: vi.fn(async () => true),
    }
    const catalog = async () => []
    const suite = new SessionNativeOperations({ nativeRequest }, controller, catalog, events)
    const server = await startNativeAgentModelsServer()
    server.bind({
      catalog,
      controller,
      sessionTools: suite,
      switchThread: async () => {},
      reserve: () => true,
      commit: () => {},
      release: () => {},
    })
    observe({
      type: 'native-session-request-event',
      event: 'requested',
      reference: 'approval-1',
      requestId: 7,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'target', turnId: 'turn', itemId: 'item', reason: 'Edit file' },
    })
    const child = spawn(process.execPath, [
      path.resolve('packages/cli/assets/launcher/native-agent-models-mcp.mjs'),
      server.bindingPath,
    ], { stdio: ['pipe', 'pipe', 'pipe'] })
    const responses = new Map<number, any>()
    let output = '', elicitations = 0
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      output += chunk
      let index
      while ((index = output.indexOf('\n')) !== -1) {
        const message = JSON.parse(output.slice(0, index))
        output = output.slice(index + 1)
        if (message.method === 'elicitation/create') {
          elicitations++
        } else responses.set(message.id, message)
      }
    })
    const call = async (id: number, method: string, params: unknown) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      await vi.waitFor(() => expect(responses.has(id)).toBe(true))
      return responses.get(id).result
    }
    try {
      await call(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} })
      const args = {
        runtime: 'codex',
        sessionId: 'target',
        action: 'respond',
        reference: 'approval-1',
        result: { decision: 'accept' },
      }
      const noSource = await call(2, 'tools/call', { name: 'session_requests', arguments: args })
      expect(JSON.parse(noSource.content[0].text)).toMatchObject({
        status: 'rejected',
        reason: 'session-source-unavailable',
      })
      const channel = await call(3, 'tools/call', {
        name: 'session_requests',
        arguments: args,
        _meta: { 'openai/threadId': 'source', 'cordisx/channelContext': {} },
      })
      expect(JSON.parse(channel.content[0].text)).toMatchObject({ reason: 'session-source-unavailable' })
      const meta = { 'openai/threadId': 'source' }
      const wrongTarget = await call(4, 'tools/call', {
        name: 'session_requests',
        arguments: { ...args, sessionId: 'other' },
        _meta: meta,
      })
      expect(JSON.parse(wrongTarget.content[0].text)).toMatchObject({ status: 'expired' })
      expect(respond).not.toHaveBeenCalled()
      const accepted = await call(5, 'tools/call', { name: 'session_requests', arguments: args, _meta: meta })
      expect(JSON.parse(accepted.content[0].text)).toMatchObject({ status: 'submitted' })
      expect(elicitations).toBe(0)
      expect(respond).toHaveBeenCalledOnce()
      expect(respond).toHaveBeenCalledWith({
        requestId: 7,
        reference: 'approval-1',
        threadId: 'target',
        result: { decision: 'accept' },
      })
    } finally {
      const exited = once(child, 'exit')
      child.stdin.end()
      child.kill()
      await exited
      events.close()
      await server.close()
    }
  })
})
