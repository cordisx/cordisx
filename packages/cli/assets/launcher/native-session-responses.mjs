/** Route replies only to requests retained by this native connection. */
export function dispatchNativeSessionResponse(message, { chatControl, write, control, stop }) {
  if (typeof message.id !== 'string') return false
  const respond = message.type === 'native-approval-response'
    ? chatControl.respond
    : message.type === 'native-session-request-response'
    ? chatControl.respondSessionRequest
    : undefined
  if (!respond) return false
  void respond(message).then(value => write(control, { id: message.id, ok: true, value }))
    .catch(() => write(control, { id: message.id, ok: false }).catch(stop))
  return true
}
