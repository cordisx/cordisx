type Browser = {
  readonly navigator?: Pick<Navigator, 'locks'>
  readonly document?: Pick<Document, 'visibilityState'>
}

// Short standalone requests yield the HTTP/1 origin pool. A FIFO lane also leaves
// connections for other tabs' admission, commands, resource transfers and writes.
const shortWaitMs = 350
// Without browser coordination, match the existing managed-service observation window.
const fallbackWaitMs = 750
const longWaitMs = 15_000
const longPollLock = 'cordisx-manager-lifecycle-long-poll-v1'
const shortPollLock = 'cordisx-manager-lifecycle-short-poll-v1'

/** The locks budget idle HTTP connection time. Every request still belongs to its original renderer. */
export async function withLifecyclePollWindow<T>(
  browser: Browser,
  admitted: boolean,
  signal: AbortSignal,
  poll: (timeoutMs: number) => Promise<T>,
): Promise<T> {
  // Admission can depend on a synchronize command. Issue its first poll immediately.
  if (!admitted) return await poll(shortWaitMs)
  let dispatched = false
  const send = (timeoutMs: number) => {
    signal.throwIfAborted()
    dispatched = true
    return poll(timeoutMs)
  }
  try {
    const locks = browser.navigator?.locks
    if (locks) {
      if (browser.document?.visibilityState !== 'hidden') {
        const acquired = await locks.request(
          longPollLock,
          { ifAvailable: true },
          async lock => lock ? { result: await send(longWaitMs) } : undefined,
        )
        if (acquired) return acquired.result
      }
      // A frozen tab or unavailable lock must not prevent other participants from
      // receiving a lifecycle command. Expiry only bounds waiting to start the request.
      const wait = AbortSignal.any([signal, AbortSignal.timeout(2_000)])
      return await locks.request(shortPollLock, { signal: wait }, async () => await send(shortWaitMs))
    }
  } catch (error) {
    // After dispatch only the owner's exact sequence recovery can resolve a lost response.
    if (dispatched || signal.aborted) throw error
  }
  return await send(fallbackWaitMs)
}
