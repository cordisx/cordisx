import { randomBytes } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { ChannelNativeSourceContext } from './channel-native-start-continuation.js'
import type { ChannelNativeSessionsInput } from './channel-native-sessions-input.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export function channelAcpScopedToolAuthority(
  external: ChannelNativeSessionsInput['external'],
  sources: Map<string, ChannelNativeSourceContext>,
) {
  if (!external?.channel) return {}
  return {
    tools: {
      call: external.channel,
      ...(external.sessionTools ? { sessionCall: external.sessionTools } : {}),
      context: (sessionId: string, turnId: string) => {
        const matches = [...sources.values()].filter(entry =>
          entry.threadId === sessionId && entry.turnId === turnId && entry.confirmedTurn === turnId && !entry.preparing
        )
        return matches.length === 1 ? matches[0]!.token : undefined
      },
    },
  }
}

/** One worker-bound socket, with every request attributed to its current verified Channel turn. */
export async function startChannelAcpScopedMcp(input: {
  context(): string | undefined
  call(operation: string, value: unknown, metadata: unknown): Promise<unknown>
  sessionCall?(operation: string, value: unknown, metadata: unknown): Promise<unknown>
  channelCall?(operation: string, value: unknown, metadata: unknown): Promise<unknown>
  readonly mode?: 'channel' | 'session'
  metadata?(context: string): Record<string, unknown> | undefined
}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-channel-acp-mcp-'))
  const socketPath = path.join(directory, 'tools.sock'), bindingPath = path.join(directory, 'binding.json')
  const token = randomBytes(32).toString('hex'), sockets = new Set<Socket>()
  let closed = false
  const server = createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(90_000, () => socket.destroy())
    let buffer = '', started = false
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      if (started) return
      buffer += chunk
      if (Buffer.byteLength(buffer) > 256 * 1024) return socket.destroy()
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      started = true
      void (async () => {
        try {
          const request = object(JSON.parse(buffer.slice(0, newline)))
          const context = input.context()
          const prefix = input.mode === 'session' ? 'unified-session:' : 'channel:'
          const session = input.mode !== 'session' && typeof request.operation === 'string'
            && request.operation.startsWith('unified-session:')
          const channel = input.mode === 'session' && typeof request.operation === 'string'
            && request.operation.startsWith('channel:')
          if (
            closed || request.token !== token || typeof request.operation !== 'string'
            || !(request.operation.startsWith(prefix) || session && input.sessionCall || channel && input.channelCall)
            || !context
          ) throw new Error('unavailable')
          // Ignore all caller-provided metadata; the Host selects the current turn.
          const metadata = input.metadata?.(context) ?? (input.mode === 'session' ? undefined : {
            'cordisx/channelContext': context,
            'cordisx/mcpRequestId': 'acp',
          })
          if (!metadata) throw new Error('unavailable')
          const call = session ? input.sessionCall! : channel ? input.channelCall! : input.call
          const result = await call(
            input.mode === 'session' || session ? request.operation : request.operation.slice(prefix.length),
            request.input,
            metadata,
          )
          const value = input.context() === context
            ? result
            : { status: 'reconciliation-required', code: 'CHANNEL_CONTEXT_CHANGED' }
          const encoded = JSON.stringify({ ok: true, value })
          if (Buffer.byteLength(encoded) > 8 * 1024 * 1024) throw new Error('too-large')
          socket.end(`${encoded}\n`)
        } catch {
          socket.end('{"ok":false,"error":"Channel tools unavailable"}\n')
        }
      })()
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    await chmod(socketPath, 0o600)
    await writeFile(bindingPath, JSON.stringify({ version: 1, socketPath, token }), { mode: 0o600, flag: 'wx' })
  } catch (error) {
    server.close()
    await rm(directory, { recursive: true, force: true })
    throw error
  }
  const descriptor: McpServer = {
    name: input.mode === 'session' ? 'cordisx-sessions' : 'cordisx-channel',
    command: process.execPath,
    args: [
      fileURLToPath(new URL('../../assets/launcher/native-agent-models-mcp.mjs', import.meta.url)),
      bindingPath,
      input.mode === 'session'
        ? input.channelCall ? 'session-channel-scoped' : 'session-scoped'
        : input.sessionCall
        ? 'channel-session-scoped'
        : 'channel-scoped',
    ],
    env: [],
  }
  return {
    descriptor,
    async close() {
      if (closed) return
      closed = true
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    },
  }
}
