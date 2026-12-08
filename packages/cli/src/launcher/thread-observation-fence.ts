type PendingObservation = {
  count: number
  failed: boolean
  done: Promise<boolean>
  finish: (success: boolean) => void
}

/** Coordinate only observations already being processed by this settings owner. */
export class ThreadObservationFence {
  private readonly pending = new Map<string, PendingObservation>()

  hasPending(threadId: string): boolean {
    return this.pending.has(threadId)
  }

  begin(threadId: string) {
    let entry = this.pending.get(threadId)
    if (!entry) {
      let finish!: (success: boolean) => void
      const done = new Promise<boolean>(resolve => {
        finish = resolve
      })
      entry = { count: 0, failed: false, done, finish }
      this.pending.set(threadId, entry)
    }
    entry.count++
    const current = entry
    let ended = false
    return (success = true) => {
      if (ended) return
      ended = true
      current.failed ||= !success
      current.count--
      if (current.count === 0) {
        if (this.pending.get(threadId) === current) this.pending.delete(threadId)
        current.finish(!current.failed)
      }
    }
  }

  /** Wait outside the thread lock, then require the caller to reread authoritative state. */
  async wait(threadId: string, timeoutMs: number): Promise<boolean> {
    const deadline = performance.now() + timeoutMs
    for (;;) {
      const entry = this.pending.get(threadId)
      if (!entry) return true
      const remaining = deadline - performance.now()
      if (remaining <= 0) return false
      const finished = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), remaining)
        void entry.done.then(success => {
          clearTimeout(timer)
          resolve(success)
        })
      })
      if (!finished) return false
    }
  }
}
