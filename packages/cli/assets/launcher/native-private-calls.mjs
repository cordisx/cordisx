import { readNativeLines } from './native-json-lines.mjs'

/** The intermediary owns these request IDs and never exposes late private replies to Desktop. */
export function createNativePrivateCalls({ closed, nextId, write, stop }) {
  function rejectAll(calls) {
    for (const call of calls.values()) {
      clearTimeout(call.timer)
      call.reject(new Error('Native transport closed'))
    }
    calls.clear()
  }

  function call(
    stream,
    calls,
    request,
    timeout = 30_000,
    beforeSend,
    logicalLease,
    logicalSourceThreadId,
    beforeWrite,
    afterWrite,
  ) {
    if (closed() || calls.size >= 32) return Promise.reject(new Error('Native transport unavailable'))
    const id = nextId()
    beforeSend?.(id)
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        const current = calls.get(id)
        if (!current) return
        calls.delete(id)
        clearTimeout(current.timer)
        error ? reject(error) : resolve(value)
      }
      const timer = setTimeout(() => finish(new Error('Native transport timeout')), timeout)
      calls.set(id, { resolve, reject, timer })
      const frame = { ...request, id }
      const current = async () =>
        !closed() && calls.has(id) && (!beforeWrite || await beforeWrite(frame)) && !closed() && calls.has(id)
      current.active = () => !closed() && calls.has(id)
      if (beforeWrite?.atDispatch) current.atDispatch = beforeWrite.atDispatch
      void write(stream, frame, logicalLease, logicalSourceThreadId, current).then(
        () => Promise.resolve(afterWrite?.()).catch(() => undefined),
        error => Promise.resolve(afterWrite?.(error)).catch(() => undefined).finally(() => finish(error)),
      )
    })
  }

  function settle(calls, message, isControl) {
    const pending = calls.get(message.id)
    if (!pending) return false
    calls.delete(message.id)
    clearTimeout(pending.timer)
    const failed = isControl ? message.ok !== true : message.error !== undefined
    failed
      ? pending.reject(
        Object.assign(new Error('Native request rejected'), isControl ? {} : { nativeError: message.error }),
      )
      : pending.resolve(isControl ? message.value : message.result)
    return true
  }

  // Many small lines in one chunk do not count as one large request.
  const readLines = (stream, receive, maxLineBytes) => readNativeLines(stream, receive, stop, maxLineBytes)
  return { call, readLines, rejectAll, settle }
}
