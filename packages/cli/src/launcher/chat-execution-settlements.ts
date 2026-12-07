/** A closing owner must wait for the capture's existing disk settlement before classifying its outcome. */
export class ChatExecutionSettlements {
  private readonly active = new Map<string, Promise<void>>()

  get size() {
    return this.active.size
  }

  has(id: string) {
    return this.active.has(id)
  }

  async run<T>(id: string, perform: () => Promise<T>): Promise<T> {
    if (this.active.has(id)) throw new Error('EXECUTION_CAPTURE_BUSY')
    let release!: () => void
    const finished = new Promise<void>(resolve => {
      release = resolve
    })
    this.active.set(id, finished)
    try {
      return await perform()
    } finally {
      this.active.delete(id)
      release()
    }
  }

  async drain(ids: Iterable<string>, owns: (id: string) => boolean, uncertain: (id: string) => Promise<void>) {
    const failures: unknown[] = []
    for (const id of ids) {
      let pending
      while ((pending = this.active.get(id)) !== undefined) await pending
      if (owns(id)) {
        try {
          await uncertain(id)
        } catch (error) {
          failures.push(error)
        }
      }
    }
    // A settlement can have removed its capture while still releasing the write lock.
    while (this.active.size) await Promise.all(this.active.values())
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'Execution outcomes could not be persisted')
  }
}
