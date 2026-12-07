import { processIdentityStatus, processStartIdentity } from '../cli/supervisor-state.js'

/** Keep native execution captures owned by the authenticated intermediary that created them. */
export function createNativeExecutionPeerCaptures(
  call: (value: Record<string, unknown>) => Promise<unknown>,
  identity = { start: processStartIdentity, status: processIdentityStatus },
) {
  const captures = new Map<string, 'prepared' | 'pinned'>()
  const active = new Set<Promise<unknown>>()
  let pid: number | undefined, startedAt: string | undefined, fenceVersion = false, disconnected = false
  const delay = () =>
    new Promise<void>(resolve => {
      setTimeout(resolve, 100).unref()
    })
  return {
    async bind(sourcePid: number | undefined, supportsFence: boolean) {
      pid = sourcePid
      fenceVersion = supportsFence
      if (pid !== undefined) startedAt = await identity.start(pid)
    },
    async execute(
      value: Record<string, unknown>,
      reply: (result: unknown, markReplyAttempt: () => void) => Promise<void>,
    ) {
      if (disconnected) throw new Error('Native execution peer disconnected')
      const operation = (async () => {
        const result = await call(value)
        const captureId = typeof value.captureId === 'string' ? value.captureId : undefined
        if (value.type === 'execution-prepare' && result && typeof result === 'object') {
          const id = (result as { captureId?: unknown }).captureId
          if (typeof id === 'string') captures.set(id, 'prepared')
        } else if (
          captureId && ['execution-complete', 'execution-abandon', 'execution-uncertain'].includes(String(value.type))
        ) {
          captures.delete(captureId)
        }
        await reply(result, () => {
          if (captureId && value.type === 'execution-queue-pin' && result === true) captures.set(captureId, 'pinned')
        })
        return result
      })()
      active.add(operation)
      void operation.finally(() => active.delete(operation)).catch(() => undefined)
      return await operation
    },
    disconnect() {
      if (disconnected) return
      disconnected = true
      void (async () => {
        while (active.size) await Promise.allSettled([...active])
        if (captures.size === 0 || pid === undefined) return
        for (;;) {
          if (startedAt !== undefined) {
            if (await identity.status(pid, startedAt) === 'dead') break
          } else {
            try {
              process.kill(pid, 0)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ESRCH') break
            }
          }
          await delay()
        }
        for (const [captureId, state] of captures) {
          const type = fenceVersion && state === 'prepared' ? 'execution-abandon' : 'execution-uncertain'
          await call({ type, captureId }).catch(() => undefined)
        }
        captures.clear()
      })()
    },
  }
}
