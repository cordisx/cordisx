import { expect, it } from 'vitest'
import { AcpTransport } from '../packages/cli/src/launcher/acp-transport.js'

const agent = String.raw`
const readline = require('node:readline')
const send = item => process.stdout.write(JSON.stringify(item) + '\n')
readline.createInterface({ input: process.stdin }).on('line', line => {
  const item = JSON.parse(line)
  if (item.method === 'initialize') {
    send({ jsonrpc: '2.0', id: item.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (item.method === 'session/prompt') {
    global.promptId = item.id
    send({ jsonrpc: '2.0', id: 'permission-1', method: 'session/request_permission', params: {
      sessionId: 'session', toolCall: { toolCallId: 'tool', title: 'Example', kind: 'execute', status: 'pending' },
      options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny once', kind: 'reject_once' }]
    } })
  } else if (item.id === 'permission-1' && item.result) {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(item.result.outcome) }
    } } })
    send({ jsonrpc: '2.0', id: global.promptId, result: { stopReason: 'end_turn' } })
  }
})
`

it('does not grant an ACP tool permission when no approval handler exists', async () => {
  const updates: string[] = []
  const { transport } = await AcpTransport.start({
    executable: process.execPath,
    args: ['-e', agent],
    cwd: process.cwd(),
    env: process.env,
    handlers: {
      update: event => {
        if (event.update.sessionUpdate === 'agent_message_chunk' && event.update.content.type === 'text') {
          updates.push(event.update.content.text)
        }
      },
    },
  })
  try {
    const result = await transport.request<{ stopReason: string }>('session/prompt', {
      sessionId: 'session',
      prompt: [{ type: 'text', text: 'fixture' }],
    }, 3_000)
    expect(result.stopReason).toBe('end_turn')
    expect(updates.map(text => JSON.parse(text))).toEqual([{ outcome: 'cancelled' }])
  } finally {
    await transport.close()
  }
})

it('closes the owned connection when a native request times out', async () => {
  const { transport } = await AcpTransport.start({
    executable: process.execPath,
    args: ['-e', agent],
    cwd: process.cwd(),
    env: process.env,
    handlers: { update: () => {} },
  })
  try {
    await expect(transport.request('session/new', { cwd: process.cwd(), mcpServers: [] }, 100))
      .rejects.toThrow('ACP_REQUEST_TIMEOUT')
    await expect(transport.closed).resolves.toBeUndefined()
  } finally {
    await transport.close()
  }
})
