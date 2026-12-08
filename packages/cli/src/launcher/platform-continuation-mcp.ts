import { randomBytes } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { McpServer } from '@agentclientprotocol/sdk'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export interface PlatformContinuationAcpMcpOptions {
  readonly sessionId: string
  activeTurn(): string | undefined
  readHistory(input: {
    readonly sessionId: string
    readonly turnId: string
    readonly limit?: number
    readonly cursor?: string
    readonly verifyActiveTurn: () => boolean
  }): Promise<unknown>
}

export interface PlatformContinuationAcpMcpHandle {
  readonly descriptor: Extract<McpServer, { command: string }>
  close(): Promise<void>
}

/**
 * Worker-bound MCP Unix socket exposing ONLY `cordisx_continuation_history` for an active
 * Platform continuation ACP session. Every call is bound to the currently active turn and
 * verified both before and after reading from `PlatformContinuationHistoryReader`.
 */
export async function startPlatformContinuationAcpMcp(
  options: PlatformContinuationAcpMcpOptions,
): Promise<PlatformContinuationAcpMcpHandle> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-plat-cont-mcp-'))
  const socketPath = path.join(directory, 'tools.sock')
  const bindingPath = path.join(directory, 'binding.json')
  const token = randomBytes(32).toString('hex')
  const sockets = new Set<Socket>()
  let closed = false

  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(90_000, () => socket.destroy())
    let buffer = ''
    let started = false
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      if (started) return
      buffer += chunk
      if (Buffer.byteLength(buffer) > 256 * 1024) {
        socket.destroy()
        return
      }
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      started = true
      void (async () => {
        try {
          const request = object(JSON.parse(buffer.slice(0, newline)))
          const turnId = options.activeTurn()
          if (
            closed
            || request.token !== token
            || request.operation !== 'platform-continuation:history'
            || typeof turnId !== 'string'
            || !turnId
          ) {
            throw new Error('unavailable')
          }

          const rawArgs = object(request.input)
          if (Object.keys(rawArgs).some((key) => key !== 'limit' && key !== 'cursor')) {
            throw new Error('invalid-arguments')
          }
          let limit: number | undefined
          if (rawArgs.limit !== undefined) {
            if (typeof rawArgs.limit !== 'number' || !Number.isInteger(rawArgs.limit) || rawArgs.limit < 1) {
              throw new Error('invalid-arguments')
            }
            limit = Math.min(rawArgs.limit, 32)
          }
          let cursor: string | undefined
          if (rawArgs.cursor !== undefined) {
            if (typeof rawArgs.cursor !== 'string' || rawArgs.cursor.length === 0 || rawArgs.cursor.length > 48) {
              throw new Error('invalid-arguments')
            }
            cursor = rawArgs.cursor
          }

          const result = await options.readHistory({
            sessionId: options.sessionId,
            turnId,
            ...(limit === undefined ? {} : { limit }),
            ...(cursor === undefined ? {} : { cursor }),
            verifyActiveTurn: () => !closed && options.activeTurn() === turnId,
          })

          // Fail closed if the turn completed, aborted, or changed while history was being projected.
          const value = !closed && options.activeTurn() === turnId
            ? result
            : { status: 'unavailable' }

          const encoded = JSON.stringify({ ok: true, value })
          if (Buffer.byteLength(encoded) > 8 * 1024 * 1024) {
            throw new Error('too-large')
          }
          socket.end(`${encoded}\n`)
        } catch {
          socket.end('{"ok":false,"error":"Continuation history unavailable"}\n')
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

  const descriptor: Extract<McpServer, { command: string }> = {
    name: 'cordisx-continuation',
    command: process.execPath,
    args: [
      fileURLToPath(new URL('../../assets/launcher/native-agent-models-mcp.mjs', import.meta.url)),
      bindingPath,
      'platform-continuation-scoped',
    ],
    env: [],
  }

  return {
    descriptor,
    async close() {
      if (closed) return
      closed = true
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    },
  }
}
