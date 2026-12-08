import { permittedTaskBindingSize } from '../platform-turn-files.js'
import type { CdpSession } from './cdp-session.js'

export const PLATFORM_TASKS_BINDING = '__cordisxPlatformTasksRequestV1'
const RECEIVER = '__cordisxPlatformTasksReceiveV1'

/** Transport only: the service verifies the signed principal, policy and exact operation. */
export function installRemotePlatformTasksBinding(input: {
  readonly session: CdpSession
  readonly signal: AbortSignal
  readonly request: (payload: string) => Promise<unknown>
}): () => void {
  let active = 0
  return input.session.onEvent('Runtime.bindingCalled', params => {
    if (params.name !== PLATFORM_TASKS_BINDING || typeof params.payload !== 'string') return
    const payload = params.payload
    const contextId = params.executionContextId
    void (async () => {
      let requestId: string | undefined
      let value: unknown
      try {
        if (
          input.signal.aborted || !Number.isInteger(contextId) || active >= 32
          || !permittedTaskBindingSize(payload, Buffer.byteLength(payload), 256 * 1024)
        ) throw new Error()
        const raw: unknown = JSON.parse(payload)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error()
        requestId = (raw as { requestId?: unknown }).requestId as string
        if (typeof requestId !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/u.test(requestId)) throw new Error()
        active++
        try {
          value = await input.request(payload)
        } finally {
          active--
        }
      } catch {
        value = {
          ok: false,
          error: {
            code: 'adapter-failure',
            message: 'The service could not confirm whether the task operation completed.',
            retryable: false,
          },
        }
      }
      if (!requestId || input.signal.aborted || !Number.isInteger(contextId)) return
      await input.session.send('Runtime.evaluate', {
        expression: `void globalThis.${RECEIVER}?.(${JSON.stringify(JSON.stringify({ requestId, ok: true, value }))})`,
        contextId,
        allowUnsafeEvalBlockedByCSP: true,
      }).catch(() => undefined)
    })()
  })
}
