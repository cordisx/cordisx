/** Preserve Desktop input ordering while observing queue and startup wait separately. */
export function observeNativeInput({ input, readLines, diagnostics, ready, forward, stop, ended }) {
  let queue = Promise.resolve()
  readLines(input, line => {
    let message
    try {
      message = JSON.parse(line)
      diagnostics.queued(message)
    } catch { /* Native processing still owns malformed requests. */ }
    queue = queue.then(async () => {
      diagnostics.stage(message, 'input-queue', 'ready')
      await diagnostics.measure(message, 'transport-ready', () => ready)
      await forward(line)
    }).catch(stop)
  })
  input.once('end', () => {
    ended.observe()
    void queue.finally(ended.close)
  })
}
