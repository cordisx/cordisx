import type { NativeQueueAuthority } from '../../assets/launcher/native-queue-authority.mjs'

type Authority = Pick<
  NativeQueueAuthority<never, { serviceFingerprint: string }>,
  'reserve' | 'authorize' | 'complete' | 'close'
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
      if (value.type === 'queue-authorize') return await authority.authorize(requestId)
      if (value.type === 'queue-complete') {
        await authority.complete(requestId)
        return true
      }
      if (
        value.type !== 'queue-reserve' || typeof value.ticket !== 'string' || typeof value.threadId !== 'string'
        || typeof value.queueId !== 'string' || typeof value.payloadDigest !== 'string'
      ) throw new Error('Invalid queued request')
      return await authority.reserve({
        ticket: value.ticket,
        threadId: value.threadId,
        queueId: value.queueId,
        payloadDigest: value.payloadDigest,
        requestId,
      })
    },
    async disconnected() {
      await authority?.close()
    },
  }
}
