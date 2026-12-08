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
        // A v1 fence cannot write before a successful pin response. Once the
        // peer is closed and that capture's control calls finish, a prepared
        // capture is undispatched. Other captures may still be in flight.
        const cleanup = new Map<string, Promise<void>>()
        const retryAfter = new Map<string, number>()
        let ownerDead = false
        const retire = (captureId: string, type: 'execution-abandon' | 'execution-uncertain') => {
          if (
            captureOperations.has(captureId) || cleanup.has(captureId)
            || (retryAfter.get(captureId) ?? 0) > Date.now() || registry.get(captureId) !== owner
          ) return
          const pending = Promise.resolve().then(() => call({ type, captureId })).then(
            () => {
              forget(captureId)
              retryAfter.delete(captureId)
            },
            () => {
              retryAfter.set(captureId, Date.now() + 1_000)
            },
          ).finally(() => cleanup.delete(captureId))
          cleanup.set(captureId, pending)
        }
        for (;;) {
          for (const [captureId, state] of owner.captures) {
            if (owner.fenceVersion && state === 'prepared') retire(captureId, 'execution-abandon')
            else if (ownerDead) retire(captureId, 'execution-uncertain')
          }
          if (!owner.captures.size && !active.size && !cleanup.size) return
          if (
            owner.pid === undefined && !active.size && !cleanup.size
            && ![...owner.captures.values()].some(state => owner.fenceVersion && state === 'prepared')
          ) return
          const wasDead = ownerDead
          if (!ownerDead && owner.pid !== undefined && owner.startedAt !== undefined) {
            ownerDead = await identity.status(owner.pid, owner.startedAt) === 'dead'
          } else if (!ownerDead && owner.pid !== undefined) {
            try {
              process.kill(owner.pid, 0)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ESRCH') ownerDead = true
            }
          }
          if (!wasDead && ownerDead) continue
          await Promise.race([
            ...[...active].map(operation => operation.then(() => undefined, () => undefined)),
            ...cleanup.values(),
            delay(),
          ])
        }
      })()
    },
  }
}
