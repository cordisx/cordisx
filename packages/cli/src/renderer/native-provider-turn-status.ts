import { nativeModelProviderInteractionAllowed } from './adapter/native-model-provider-interaction.js'
import { nativeProviderTiming, record, refreshNativeTurnStatus } from './native-model-provider-state.js'
import { sameNativeSubmissionScope } from './native-provider-read-admission.js'
import type { NativeSubmissionScope } from './native-provider-selection-contracts.js'

export const nativeLatestTurnParameters = (threadId: string) => ({
  threadId,
  limit: 1,
  itemsView: 'notLoaded',
  sortDirection: 'desc',
})

interface TurnStatusOwner {
  disposed(): boolean
  composer(): HTMLElement | undefined
  scope(): NativeSubmissionScope
  navigation(): number
  current(navigation: number, threadId: string): boolean
  read(threadId: string): Promise<unknown>
  readLatestTurn?(threadId: string): Promise<unknown>
  readEditableTurn?(threadId: string, turnId: string): Promise<unknown>
  publish(): void
  refreshSelection(): Promise<unknown>
}

/** Track the visible turn and fence asynchronous status reads to its lifetime. */
export class NativeProviderTurnStatus {
  busy = false
  private generation = 0
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly owner: TurnStatusOwner) {}

  advance(): void {
    this.generation += 1
  }

  /** Read metadata only; a stopped run must still be this composer's latest idle turn. */
  async refreshInterrupted(threadId: string): Promise<string | undefined> {
    return this.refreshTerminal(threadId, false)
  }

  /** Editing accepts a settled latest turn; Resume remains interrupted-only. */
  async refreshEditable(threadId: string, turnId?: string): Promise<string | undefined> {
    const scope = this.owner.scope()
    const result = await this.refreshTerminal(threadId, true, turnId)
    if (result || this.owner.disposed() || !sameNativeSubmissionScope(scope, this.owner.scope())) return result
    // Stop/completion may publish while metadata is pending. Re-read metadata once, never replay a send.
    return this.refreshTerminal(threadId, true, turnId)
  }

  private async refreshTerminal(threadId: string, editing: boolean, turnId?: string): Promise<string | undefined> {
    const scope = this.owner.scope(), generation = this.generation
    const composer = this.owner.composer()
    if (
      this.owner.disposed() || !composer?.isConnected || scope.threadId !== threadId
      || !nativeModelProviderInteractionAllowed(composer, { allowSubmitInertComposer: true })
      || !this.owner.readLatestTurn
    ) return undefined
    try {
      const turns = record(
        await (editing && turnId !== undefined
          ? this.owner.readEditableTurn?.(threadId, turnId)
          : this.owner.readLatestTurn(threadId)),
      )
      const latest = Array.isArray(turns?.data) && turns.data.length === 1 ? record(turns.data[0]) : undefined
      const thread = record(record(await this.owner.read(threadId))?.thread)
      if (
        this.owner.disposed() || !composer.isConnected || generation !== this.generation
        || !sameNativeSubmissionScope(scope, this.owner.scope()) || thread?.id !== threadId
        || record(thread.status)?.type !== 'idle' || !latest
        || turnId !== undefined && latest.id !== turnId
        || !(latest.status === 'interrupted'
          || editing && (latest.status === 'completed' || latest.status === 'failed'))
        || typeof latest.id !== 'string' || !latest.id || latest.id.length > 512
        || /[\0\r\n]/u.test(latest.id)
      ) return undefined
      this.clearRetry()
      this.advance()
      this.busy = false
      this.owner.publish()
      return latest.id
    } catch {
      return undefined
    }
  }

  /** Question replies can arrive before the renderer receives the active-turn event. */
  async refreshQuestion(threadId: string): Promise<boolean> {
    const scope = this.owner.scope()
    const generation = this.generation
    const composer = this.owner.composer()
    if (
      this.owner.disposed() || !composer?.isConnected || scope.threadId !== threadId
      || !nativeModelProviderInteractionAllowed(composer)
      || !composer.querySelector('[data-codex-composer-request-navigation="true"]')
    ) return false
    try {
      const result = record(await this.owner.read(threadId))
      const thread = record(result?.thread)
      const status = record(thread?.status)?.type
      if (
        this.owner.disposed() || !composer.isConnected || generation !== this.generation
        || !sameNativeSubmissionScope(scope, this.owner.scope()) || thread?.id !== threadId
        || status !== 'active' && status !== 'idle'
        || !composer.querySelector('[data-codex-composer-request-navigation="true"]')
      ) return false
      this.clearRetry()
      this.advance()
      this.busy = status === 'active'
      this.owner.publish()
      if (this.busy) this.schedule(threadId)
      return true
    } catch {
      return false
    }
  }

  clearRetry(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    delete this.timer
  }

  schedule(threadId: string): void {
    if (this.owner.disposed() || !this.busy || this.timer !== undefined) return
    const navigationGeneration = this.owner.navigation()
    const turnGeneration = this.generation
    this.timer = setTimeout(() => {
      delete this.timer
      void this.refreshTurnStatus(navigationGeneration, turnGeneration, threadId)
    }, nativeProviderTiming.turnRetryMs)
  }

  private async refreshTurnStatus(navigation: number, turn: number, threadId: string): Promise<void> {
    await refreshNativeTurnStatus({
      current: () => this.busy && turn === this.generation && this.owner.current(navigation, threadId),
      read: () => this.owner.read(threadId),
      update: async busy => {
        this.busy = busy
        this.owner.publish()
        if (!busy) await this.owner.refreshSelection()
      },
      retry: () => this.schedule(threadId),
    })
  }
}
