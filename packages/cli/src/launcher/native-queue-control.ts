import type { NativeQueueAuthority } from '../../assets/launcher/native-queue-authority.mjs'

type Authority = Pick<
  NativeQueueAuthority<never, { serviceFingerprint: string }>,
  'reserve' | 'authorize' | 'validateForWrite' | 'abandonUnsent' | 'complete' | 'close'
>

export interface NativeQueueControl {
  bind(authority: Authority): void
  handle(value: Record<string, unknown>): Promise<unknown>
  disconnected(): Promise<void>
}

export function nativeQueueControl(): NativeQueueControl {
  let authority: Authority | undefined
  return {
    bind(value) {
      if (authority) throw new Error('Native queue authority already bound')
      authority = value
    },
    async handle(value) {
      if (!authority || !['string', 'number'].includes(typeof value.requestId)) throw new Error('Queue unavailable')
      const requestId = value.requestId as string | number
      if (value.type === 'queue-authorize') {
        if (value.imageBytesDigest !== undefined && typeof value.imageBytesDigest !== 'string') {
          throw new Error('Invalid queued image binding')
        }
        return await authority.authorize(requestId, value.imageBytesDigest as string | undefined)
      }
      if (value.type === 'queue-validate-write') return await authority.validateForWrite(requestId)
      if (value.type === 'queue-abandon') {
        if (typeof value.abandonToken !== 'string') throw new Error('Invalid queue abandonment')
        return await authority.abandonUnsent(requestId, value.abandonToken)
      }
      if (value.type === 'queue-complete') {
        await authority.complete(requestId)
        return true
      }
      if (
        value.type !== 'queue-reserve' || typeof value.ticket !== 'string' || typeof value.threadId !== 'string'
        || typeof value.queueId !== 'string' || typeof value.payloadDigest !== 'string'
        || typeof value.contextDigest !== 'string'
        || value.hasImage !== undefined && typeof value.hasImage !== 'boolean'
        || value.compactImageDigest !== undefined && typeof value.compactImageDigest !== 'string'
        || value.compactContextDigests !== undefined && (
            !Array.isArray(value.compactContextDigests) || value.compactContextDigests.length === 0
            || value.compactContextDigests.length > 2
            || !value.compactContextDigests.every(digest => typeof digest === 'string')
          )
        || value.directPayloadDigest !== undefined
          && (value.kind !== 'steer' || typeof value.directPayloadDigest !== 'string')
        || value.newlinePayloadDigest !== undefined && typeof value.newlinePayloadDigest !== 'string'
        || value.kind !== undefined && value.kind !== 'steer'
        || value.kind === 'steer' && typeof value.expectedTurnId !== 'string'
        || value.kind === undefined && value.expectedTurnId !== undefined
      ) throw new Error('Invalid queued request')
      return await authority.reserve({
        ticket: value.ticket,
        threadId: value.threadId,
        queueId: value.queueId,
        payloadDigest: value.payloadDigest,
        contextDigest: value.contextDigest,
        ...(Array.isArray(value.compactContextDigests)
          ? { compactContextDigests: value.compactContextDigests as readonly string[] }
          : {}),
        ...(typeof value.directPayloadDigest === 'string' ? { directPayloadDigest: value.directPayloadDigest } : {}),
        ...(typeof value.newlinePayloadDigest === 'string' ? { newlinePayloadDigest: value.newlinePayloadDigest } : {}),
        requestId,
        ...(value.hasImage === true ? { hasImage: true } : {}),
        ...(typeof value.compactImageDigest === 'string' ? { compactImageDigest: value.compactImageDigest } : {}),
        ...(value.kind === 'steer' ? { kind: 'steer' as const, expectedTurnId: value.expectedTurnId as string } : {}),
      })
    },
    async disconnected() {
      await authority?.close()
    },
  }
}
