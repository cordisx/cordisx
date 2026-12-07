import { processIdentityStatus, processStartIdentity } from '../cli/supervisor-state.js'
import type { Socket } from 'node:net'

type CaptureState = 'prepared' | 'pinned'
type PeerOwner = {
  captures: Map<string, CaptureState>
  disconnected: boolean
  fenceVersion: boolean
  pid: number | undefined
  startedAt: string | undefined
}

/** Keep capture identities distinct across authenticated peer connections. */
export function createNativeExecutionCaptureRegistry() {
  return new Map<string, PeerOwner>()
}

/** Mark a pin as potentially visible immediately before attempting its response. */
export async function replyNativeExecution(
  peer: Pick<ReturnType<typeof createNativeExecutionPeerCaptures>, 'execute'>,
  value: Record<string, unknown>,
  socket: Socket,
  write: (socket: Socket, value: unknown) => Promise<void>,
) {
  await peer.execute(value, async (result, markReplyAttempt) => {
    if (socket.destroyed) throw new Error('Native intermediary unavailable')
    markReplyAttempt()
    await write(socket, { id: value.id, ok: true, value: result })
  })
}

/** Keep native execution captures owned by the authenticated intermediary that created them. */
export function createNativeExecutionPeerCaptures(
  call: (value: Record<string, unknown>) => Promise<unknown>,
  identity = { start: processStartIdentity, status: processIdentityStatus },
  registry = createNativeExecutionCaptureRegistry(),
) {
  const owner: PeerOwner = {
    captures: new Map(),
    disconnected: false,
    fenceVersion: false,
    pid: undefined,
    startedAt: undefined,
  }
  const active = new Set<Promise<unknown>>()
  const captureOperations = new Map<string, Promise<void>>()
  const delay = () =>
    new Promise<void>(resolve => {
      setTimeout(resolve, 1_000).unref()
    })
  const forget = (captureId: string) => {
    owner.captures.delete(captureId)
    if (registry.get(captureId) === owner) registry.delete(captureId)
  }
  const claim = (captureId: string) => {
    if (owner.captures.has(captureId)) return
    throw new Error('Native execution capture unavailable')
  }
  return {
    async bind(sourcePid: number | undefined, supportsFence: boolean) {
      owner.pid = sourcePid
      owner.fenceVersion = supportsFence
      if (owner.pid !== undefined) owner.startedAt = await identity.start(owner.pid)
    },
    async execute(
      value: Record<string, unknown>,
      reply: (result: unknown, markReplyAttempt: () => void) => Promise<void>,
    ) {
      if (owner.disconnected) throw new Error('Native execution peer disconnected')
      const captureId = typeof value.captureId === 'string' ? value.captureId : undefined
      if (captureId) claim(captureId)
      const previous = captureId ? captureOperations.get(captureId) : undefined
      const operation = (async () => {
        if (previous) await previous
        if (owner.disconnected) throw new Error('Native execution peer disconnected')
        if (captureId) claim(captureId)
        const result = await call(value)
        if (value.type === 'execution-prepare' && result && typeof result === 'object') {
          const id = (result as { captureId?: unknown }).captureId
          if (typeof id === 'string') {
            if (registry.has(id)) throw new Error('Native execution capture unavailable')
            owner.captures.set(id, 'prepared')
            registry.set(id, owner)
          }
        } else if (
          captureId && ['execution-complete', 'execution-abandon', 'execution-uncertain'].includes(String(value.type))
        ) {
          forget(captureId)
        }
        await reply(result, () => {
          if (captureId && value.type === 'execution-queue-pin' && result === true) {
            owner.captures.set(captureId, 'pinned')
          }
        })
        return result
      })()
      if (captureId) {
        const settled = operation.then(() => undefined, () => undefined)
        captureOperations.set(captureId, settled)
        void settled.then(() => {
          if (captureOperations.get(captureId) === settled) captureOperations.delete(captureId)
        })
      }
      active.add(operation)
      void operation.finally(() => active.delete(operation)).catch(() => undefined)
      return await operation
    },
    disconnect() {
      if (owner.disconnected) return
      owner.disconnected = true
      void (async () => {
        while (active.size) await Promise.allSettled([...active])
        // A v1 fence cannot write before a successful pin response. Once the
        // peer is closed and its in-flight control calls finish, prepared-only
        // captures are provably undispatched and cannot be adopted by a peer.
        for (;;) {
          for (const [captureId, state] of owner.captures) {
            if (!owner.fenceVersion || state !== 'prepared' || registry.get(captureId) !== owner) continue
            try {
              await call({ type: 'execution-abandon', captureId })
              forget(captureId)
            } catch { /* Retry when a temporarily unavailable owner reconnects. */ }
          }
          if (!owner.captures.size) return
          if (owner.pid === undefined) return
          if (owner.startedAt !== undefined) {
            if (await identity.status(owner.pid, owner.startedAt) === 'dead') break
          } else {
            try {
              process.kill(owner.pid, 0)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ESRCH') break
            }
          }
          await delay()
        }
        for (const [captureId, state] of owner.captures) {
          if (registry.get(captureId) !== owner) continue
          const type = owner.fenceVersion && state === 'prepared' ? 'execution-abandon' : 'execution-uncertain'
          try {
            await call({ type, captureId })
            forget(captureId)
          } catch { /* Keep unresolved captures when the owner cannot be reached. */ }
        }
      })()
    },
  }
}
