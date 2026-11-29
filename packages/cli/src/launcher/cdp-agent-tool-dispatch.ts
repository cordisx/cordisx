import type { CdpSession } from './cdp-session.js'

/** Native-only callbacks stay in the renderer that owns the registered tool. */
export function cdpAgentToolDispatch(
  session: Pick<CdpSession, 'send'>,
  executionContextId: unknown,
  closed: () => boolean,
) {
  return async (request: Record<string, unknown>): Promise<unknown> => {
    if (closed() || !Number.isInteger(executionContextId)) {
      throw new Error('agent tool renderer closed or context missing')
    }
    const evaluated = await session.send('Runtime.evaluate', {
      expression: `globalThis.__cordisxDispatchAgentToolV1(${JSON.stringify(request)})`,
      contextId: executionContextId,
      awaitPromise: true,
      returnByValue: true,
    }, 25_000)
    if (closed() || evaluated.exceptionDetails !== undefined) throw new Error('agent tool renderer unavailable')
    return (evaluated.result as { value?: unknown } | undefined)?.value
  }
}
