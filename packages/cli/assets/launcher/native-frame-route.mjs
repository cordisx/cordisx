const guarded = new Set(['turn/start', 'turn/steer', 'turn/addUserMessage'])

/** Take the route before any asynchronous preparation or authorization. */
export function captureIncomingNativeRoute(line, transport) {
  let incoming
  try {
    incoming = JSON.parse(line)
  } catch {
    return undefined
  }
  return guarded.has(incoming?.method) && typeof incoming.params?.threadId === 'string'
    ? transport.captureThreadRoute(incoming.params.threadId)
    : undefined
}

export function bindIncomingNativeRoute(line, transport, tracking) {
  const expectedRoute = captureIncomingNativeRoute(line, transport)
  const forwardNative = (value, lease, sourceThreadId, beforeWrite) =>
    tracking.send(value, lease, sourceThreadId, beforeWrite, expectedRoute)
  return { expectedRoute, forwardNative }
}

/** Check an already-consumed operation without authorizing it a second time. */
export function markedNativeWriteGuard(controlCall, token, requestId) {
  const guard = async () => true
  guard.atDispatch = async () => await controlCall('validate-write', { token, requestId }) === true
  return guard
}

export function failedMarkedCompletion(token, requestId, attempted, error) {
  return {
    token,
    requestId,
    succeeded: false,
    ...(!attempted || error?.nativeNotWritten ? { notDispatched: true } : {}),
  }
}

export function forwardMarkedNative(forward, message, controlCall, token) {
  return forward(JSON.stringify(message), undefined, undefined, markedNativeWriteGuard(controlCall, token, message.id))
}

export async function completeFailedMarked(controlCall, token, requestId, attempted, error) {
  await controlCall('complete', failedMarkedCompletion(token, requestId, attempted, error)).catch(() => undefined)
}

/** A managed existing thread must use the service selected by its owner. */
export function assertManagedNativeRoute(message, dispatch, route) {
  if (message.method !== 'turn/start' || !route) return
  if (route.unbound ? dispatch.providerId !== 'openai' : route.providerId !== dispatch.providerId) {
    throw new Error('Managed conversation service changed')
  }
}
