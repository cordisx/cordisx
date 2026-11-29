type Listener = (event: Record<string, unknown>) => void
type Subscribe = (listener: Listener) => (() => void) | undefined
type Entry = {
  readonly listener: Listener
  readonly native: (() => void) | undefined
  external: (() => void) | undefined
}

/** Observers may join before the optional ACP runtime is attached to its store. */
export class ChannelApprovalObservers {
  private readonly entries = new Set<Entry>()
  private external: Subscribe | undefined
  private closed = false
  constructor(private readonly subscribeNative: Subscribe) {}

  attachExternal(subscribe: Subscribe): void {
    if (this.closed || this.external) throw new Error('CHANNEL_APPROVAL_OBSERVERS_UNAVAILABLE')
    this.external = subscribe
    try {
      for (const entry of this.entries) entry.external = subscribe(entry.listener)
    } catch (error) {
      for (const entry of this.entries) {
        entry.external?.()
        entry.external = undefined
      }
      this.external = undefined
      throw error
    }
  }

  subscribe(listener: Listener): () => void {
    if (this.closed) return () => {}
    const native = this.subscribeNative(listener)
    let external: (() => void) | undefined
    try {
      external = this.external?.(listener)
    } catch (error) {
      native?.()
      throw error
    }
    const entry: Entry = { listener, native, external }
    this.entries.add(entry)
    return () => {
      if (!this.entries.delete(entry)) return
      entry.native?.()
      entry.external?.()
    }
  }

  async close(closeExternal: () => Promise<void> | undefined): Promise<void> {
    try {
      await closeExternal()
    } finally {
      this.dispose()
    }
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    for (const entry of this.entries) {
      entry.native?.()
      entry.external?.()
    }
    this.entries.clear()
    this.external = undefined
  }
}
