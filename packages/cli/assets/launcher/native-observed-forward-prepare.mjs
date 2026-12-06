const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined

/** Preserve the original Desktop request while observing execution preparation. */
export async function prepareObservedForward(line, ports) {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    await ports.forwardNative(line)
    return undefined
  }
  let params = object(message?.params)
  // The queue gate must validate the original request before owner-supplied fields are added.
  const originalQueueMessage = object(params?.responsesapiClientMetadata)?.['cordisx.queue_intent'] === undefined
    ? undefined
    : JSON.parse(line)
  await ports.diagnostics.measure(
    message,
    'context-invalidate',
    () => ports.contextCapture?.invalidate(message.method, params),
  )
  if (ports.chatControl.desktopResponse(message)) return undefined
  if (['thread/start', 'thread/resume', 'turn/start'].includes(message.method) && params && message.id !== undefined) {
    try {
      const prepared = await ports.diagnostics.measure(
        message,
        'execution-prepare',
        () => ports.chatControl.prepare(message.method, params),
      )
      await ports.tracking.track(message.id, prepared.captureId, params, prepared.params)
      message.params = prepared.params
      params = prepared.params
      line = JSON.stringify(message)
    } catch (error) {
      await ports.writeDesktop({
        id: message.id,
        error: error?.message === 'EXECUTION_STATE_UNCONFIRMED'
          ? {
            code: -32000,
            message: 'CX-SEND-EXECUTION-STATE: Not sent. Native and saved execution settings need reconciliation.',
            data: { code: 'CX-SEND-EXECUTION-STATE' },
          }
          : { code: -32000, message: 'CordisX chat execution settings could not be applied' },
      })
      return undefined
    }
  }
  return { message, params, originalQueueMessage, line }
}
