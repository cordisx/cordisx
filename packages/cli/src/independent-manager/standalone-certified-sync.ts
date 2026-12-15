import type { CertifiedWebSnapshot } from '../certified-web-snapshot.js'
import { createCertifiedWebVerifier } from '../renderer/certified-web-verifier.js'

export interface StandaloneCertifiedAdopter {
  replace(snapshot: CertifiedWebSnapshot): void
  clear(): void
  resetSession?(): void
  bindRefresh?(refresh: () => Promise<boolean>): void
}

function nextCertifiedRequestId(crypto: Crypto | undefined): string {
  if (typeof crypto?.randomUUID === 'function') return `cert-${crypto.randomUUID()}`
  if (typeof crypto?.getRandomValues === 'function') {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    return `cert-${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`
  }
  return `cert-${Date.now()}-${Math.random().toString(16).slice(2, 14)}`
}

export async function createStandaloneCertifiedSync(input: {
  readonly window: Pick<Window, 'crypto' | 'document' | 'addEventListener' | 'removeEventListener'>
  readonly publicKey: JsonWebKey
  readonly scope: Readonly<{ rendererId: string; profileId: string; ownerGeneration: string }>
  readonly requestBinding: (requestId: string) => Promise<Record<string, unknown>>
}) {
  let adopter: StandaloneCertifiedAdopter | undefined
  let closed = false
  let admitted = false
  let pollRunning: Promise<boolean> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let settleInitial!: (accepted: boolean) => void
  const initialReady = new Promise<boolean>(resolve => {
    settleInitial = resolve
  })

  let activePublicKey = structuredClone(input.publicKey)
  let activeAliasRemap: ReadonlyMap<string, string> | undefined
  const forwardSnapshot = (snapshot: CertifiedWebSnapshot): void => {
    if (!adopter) return
    if (!activeAliasRemap || activeAliasRemap.size === 0) {
      adopter.replace(snapshot)
      return
    }
    const remapped: CertifiedWebSnapshot = Object.freeze({
      ...snapshot,
      artifacts: Object.freeze(
        snapshot.artifacts.map(item => {
          const mappedAlias = activeAliasRemap!.get(item.alias)
          return mappedAlias === undefined ? item : Object.freeze({ ...item, alias: mappedAlias })
        }),
      ),
    })
    adopter.replace(remapped)
  }

  let verifier = await createCertifiedWebVerifier({
    ...(input.window.crypto ? { crypto: input.window.crypto } : {}),
    publicKey: structuredClone(activePublicKey),
    scope: input.scope,
    sink: {
      replace: forwardSnapshot,
      clear: () => adopter?.clear(),
    },
  })
  let requestBinding = input.requestBinding

  const refresh = async (): Promise<boolean> => {
    while (pollRunning) await pollRunning
    if (closed || !adopter) return false
    const run = (async () => {
      const requestId = nextCertifiedRequestId(input.window.crypto)
      const result = await requestBinding(requestId)
      const accepted = result.requestId === requestId && result.ok === true
        && await verifier.accept(result.value)
      if (!accepted) verifier.clear()
      return accepted
    })().catch(() => {
      verifier.clear()
      return false
    })
    pollRunning = run
    try {
      return await run
    } finally {
      if (pollRunning === run) pollRunning = undefined
    }
  }

  const ensureFresh = async (): Promise<boolean> => {
    if (closed) return false
    if (!admitted) return await initialReady
    return pollRunning ? await pollRunning : await refresh()
  }

  const poll = () => {
    if (!closed && admitted && !pollRunning) void refresh()
  }
  const onVisibilityChange = () => {
    if (input.window.document?.visibilityState === 'visible') poll()
  }

  const detachTimers = () => {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
    input.window.document?.removeEventListener?.('visibilitychange', onVisibilityChange)
    input.window.removeEventListener?.('focus', poll)
  }

  return Object.freeze({
    registerAdopter(sink: StandaloneCertifiedAdopter): void {
      if (closed || adopter !== undefined) throw new Error('manager-certification-unavailable')
      adopter = sink
      sink.bindRefresh?.(ensureFresh)
    },
    refresh,
    async startAfterAdmission(): Promise<boolean> {
      if (closed) {
        settleInitial(false)
        return false
      }
      admitted = true
      const accepted = await refresh()
      settleInitial(accepted)
      if (!closed) {
        timer = setInterval(poll, 5_000)
        input.window.document?.addEventListener?.('visibilitychange', onVisibilityChange)
        input.window.addEventListener?.('focus', poll)
      }
      return accepted
    },
    quiesce(): void {
      detachTimers()
      settleInitial(false)
      verifier.clear()
    },
    pause(): void {
      detachTimers()
    },
    async rebind(
      nextScope: Readonly<{ rendererId: string; profileId: string; ownerGeneration: string }>,
      nextRequestBinding: (requestId: string) => Promise<Record<string, unknown>>,
      options?: Readonly<{
        readonly publicKey?: JsonWebKey
        readonly aliasRemap?: ReadonlyMap<string, string>
      }>,
    ): Promise<boolean> {
      if (closed) return false
      detachTimers()
      while (pollRunning) await pollRunning
      if (closed) return false
      const previousVerifier = verifier
      if (options?.publicKey !== undefined) activePublicKey = structuredClone(options.publicKey)
      activeAliasRemap = options?.aliasRemap
      requestBinding = nextRequestBinding
      verifier = await createCertifiedWebVerifier({
        ...(input.window.crypto ? { crypto: input.window.crypto } : {}),
        publicKey: structuredClone(activePublicKey),
        scope: nextScope,
        sink: {
          replace: forwardSnapshot,
          clear: () => adopter?.clear(),
        },
      })
      previousVerifier.close()
      adopter?.resetSession?.()
      const accepted = await refresh()
      if (!closed && admitted) {
        timer = setInterval(poll, 5_000)
        input.window.document?.addEventListener?.('visibilitychange', onVisibilityChange)
        input.window.addEventListener?.('focus', poll)
      }
      return accepted
    },
    close(): void {
      if (closed) return
      closed = true
      detachTimers()
      settleInitial(false)
      verifier.close()
      adopter = undefined
    },
  })
}
