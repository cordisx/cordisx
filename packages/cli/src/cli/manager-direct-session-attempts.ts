import type { ManagerBootstrapEntries, ManagerBootstrapSession } from './manager-bootstrap-entries.js'

type DirectAttempt = {
  readonly entry: string
  readonly deadline: number
  issued?: string
}

/** Reconcile a lost local session response without leaving its old renderer or cookie alive. */
export class ManagerDirectSessionAttempts {
  private readonly attempts = new Map<string, DirectAttempt>()

  constructor(private readonly entries: ManagerBootstrapEntries) {}

  async issue(attempt: string | undefined, issue: () => Promise<ManagerBootstrapSession | undefined>) {
    if (attempt === undefined) return await issue()
    for (const [id, value] of this.attempts) if (value.deadline <= Date.now()) this.attempts.delete(id)
    let current = this.attempts.get(attempt)
    if (!current) {
      current = { entry: this.entries.issue(), deadline: Date.now() + 60_000 }
      this.attempts.set(attempt, current)
    }
    const result = await this.entries.exchange(current.entry, attempt, async () => {
      const session = await issue()
      if (!session) throw new Error('MANAGER_OWNER_UNAVAILABLE')
      return session
    })
    if (!result) this.attempts.delete(attempt)
    else current.issued = result.token
    return result
  }

  finalizeSession(token: string): void {
    for (const [id, value] of this.attempts) if (value.issued === token) this.attempts.delete(id)
  }

  close(): void {
    this.attempts.clear()
  }
}
