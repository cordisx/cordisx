const guarded = new Set(['turn/start', 'turn/steer', 'turn/addUserMessage'])

/** Take the route before any asynchronous preparation or authorization. */
export function captureIncomingNativeRoute(line, transport) {
  let incoming
  try { incoming = JSON.parse(line) } catch { return undefined }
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

/** A managed existing thread must use the service selected by its owner. */
export function assertManagedNativeRoute(message, dispatch, route) {
  if (message.method !== 'turn/start' || !route) return
  if (route.unbound ? dispatch.providerId !== 'openai' : route.providerId !== dispatch.providerId) {
    throw new Error('Managed conversation service changed')
  }
}
