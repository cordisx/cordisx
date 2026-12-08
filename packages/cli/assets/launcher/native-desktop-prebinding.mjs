import { NativeObservedSendEvidence } from './native-delegation-evidence.mjs'
import { prebindDesktopTarget } from './native-direct-prebind.mjs'

const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined

/** Optional source correlation is only used when a target has no owner route. */
export function createDesktopPrebinding(ports) {
  const observed = new NativeObservedSendEvidence()
  const pending = new Map()
  return {
    observe: message => observed.observe(message),
    claimSource: message => observed.claim(message),
    async prepare(line) {
      let message
      try {
        message = JSON.parse(line)
      } catch {
        return {}
      }
      const params = object(message?.params), threadId = params?.threadId
      const metadata = object(params?.responsesapiClientMetadata), config = object(params?.config)
      if (
        message?.method !== 'turn/start' || typeof threadId !== 'string'
        || ports.transport.captureThreadRoute(threadId).unbound !== true
        || metadata?.['cordisx.queue_intent'] !== undefined || Object.hasOwn(config ?? {}, ports.marker)
      ) return {}
      const source = params.toolOutput === undefined ? undefined : observed.claim(message)
      // Preserve the existing send path if its actual source event was not observed.
      if (params.toolOutput !== undefined && !source) return {}
      let scopeDenied = false
      const allowed = async () => {
        if (source && !source.current()) {
          scopeDenied = true
          return false
        }
        const result = await ports.controlCall('direct-target-scope', {
          threadId,
          turn: source?.turn ?? `direct-start:${String(message.id)}`,
          ...(source ? { source: source.source } : {}),
        }).catch(() => false)
        const ok = result === true && (!source || source.current())
        if (!ok) scopeDenied = true
        return ok
      }
      let request = pending.get(threadId)
      if (!request) {
        request = (async () => {
          let attempted = false
          const prebound = await prebindDesktopTarget(message, {
            ...ports.prebind,
            targetAllowed: allowed,
            onResumeAttempt: () => {
              attempted = true
            },
          })
          return { prebound, attempted }
        })()
        pending.set(threadId, request)
        void request.finally(() => {
          if (pending.get(threadId) === request) pending.delete(threadId)
        })
      }
      const { prebound, attempted } = await request
      const failure = !prebound
        ? (source && scopeDenied ? 'CX-SEND-SCOPE' : attempted ? 'CX-SEND-PROVIDER' : undefined)
        : undefined
      // If recovery never attempted a native resume, leave the original send
      // unchanged (including local-provider and unavailable-target behavior).
      return {
        prebound,
        source: attempted ? source : undefined,
        allowed,
        ...(failure ? { failure } : {}),
      }
    },
  }
}

/** Keep owner/source validation attached through the final native write. */
export function withObservedSource(base, source, allowed) {
  if (!source) return base
  const check = async () => {
    const ok = source.current() && await allowed()
    if (!ok) base?.notWritten?.()
    return ok
  }
  const guard = async () => await check() && (!base || await base())
  guard.atDispatch = async () => await check() && (!base?.atDispatch || await base.atDispatch())
  guard.atDispatch.current = () => source.current() && (!base?.atDispatch?.current || base.atDispatch.current())
  guard.notWritten = () => base?.notWritten?.()
  return guard
}
