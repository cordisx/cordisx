import type { ChatExecutionRecord } from './chat-execution-preferences.js'
import { projectLegacyExecutionRecord } from './chat-execution-legacy-projection.js'

export function executionRecordView(
  hostId: string,
  threadId: string,
  current: ChatExecutionRecord | undefined,
  uncertain: boolean,
) {
  if (uncertain) {
    return {
      ...(current ? projectLegacyExecutionRecord(current) : {
        hostId,
        threadId,
        revision: 0,
        defaultsRevision: 0,
        capturedDefaults: {},
      }),
      application: 'unknown' as const,
      code: 'NATIVE_EFFECT_UNCERTAIN',
    }
  }
  return current === undefined ? undefined : projectLegacyExecutionRecord(current)
}

/** Publish a disk snapshot only when no local mutation can race with it. */
export class StoreSnapshotFence {
  private generation = 0
  private active = 0
  version() {
    return this.generation
  }
  stable(version: number) {
    return this.active === 0 && this.generation === version
  }
  async read<T>(load: () => Promise<T>, publish: (value: T) => void) {
    const version = this.version()
    const result = await load()
    if (this.stable(version)) publish(result)
    return result
  }
  begin() {
    this.active++
    this.generation++
    let finished = false
    return () => {
      if (finished) return
      finished = true
      this.active--
      this.generation++
    }
  }
}

/** Keep per-thread admission independent while retaining every unresolved capture. */
export class ThreadScopedCaptures<T extends { threadId?: string; createdAt: number }> extends Map<string, T> {
  private readonly byThread = new Map<string, Set<string>>()
  private readonly preparing = new Map<string, number>()
  private readonly pins = new Map<string, number>()
  override set(id: string, value: T) {
    const previous = this.get(id)
    if (previous?.threadId) this.removeFromThread(id, previous.threadId)
    if (value.threadId) {
      const ids = this.byThread.get(value.threadId) ?? new Set<string>()
      ids.add(id)
      this.byThread.set(value.threadId, ids)
    }
    return super.set(id, value)
  }
  override delete(id: string) {
    const value = this.get(id)
    if (value?.threadId) this.removeFromThread(id, value.threadId)
    return super.delete(id)
  }
  override clear() {
    this.byThread.clear()
    super.clear()
  }
  private removeFromThread(id: string, threadId: string) {
    const ids = this.byThread.get(threadId)
    ids?.delete(id)
    if (!ids?.size) this.byThread.delete(threadId)
  }
  ids(threadId: string | undefined): Iterable<string> {
    return threadId ? this.byThread.get(threadId) ?? [] : []
  }
  hasStale(threadId: string, eligible: (id: string) => boolean) {
    for (const id of this.ids(threadId)) {
      const value = this.get(id)
      if (value && Date.now() - value.createdAt > 120_000 && eligible(id)) return true
    }
    return false
  }
  begin(threadId: string | undefined) {
    if (threadId) {
      const count = this.preparing.get(threadId) ?? 0
      if ((this.byThread.get(threadId)?.size ?? 0) + count >= 128) throw new Error('EXECUTION_CAPTURE_BUSY')
      this.preparing.set(threadId, count + 1)
    }
    let finished = false
    return (actualThread?: string) => {
      if (finished) return
      if (
        actualThread && actualThread !== threadId && (this.byThread.get(actualThread)?.size ?? 0)
              + (this.preparing.get(actualThread) ?? 0) >= 128
      ) throw new Error('EXECUTION_CAPTURE_BUSY')
      finished = true
      if (!threadId) return
      const remaining = (this.preparing.get(threadId) ?? 1) - 1
      if (remaining) this.preparing.set(threadId, remaining)
      else this.preparing.delete(threadId)
    }
  }
  isPinning(id: string) {
    return this.pins.has(id)
  }
  async withPin<R>(id: string, action: () => Promise<R>): Promise<R> {
    this.pins.set(id, (this.pins.get(id) ?? 0) + 1)
    try {
      return await action()
    } finally {
      const remaining = (this.pins.get(id) ?? 1) - 1
      if (remaining) this.pins.set(id, remaining)
      else this.pins.delete(id)
    }
  }
}
