import { nativeModelProviderInteractionAllowed } from './adapter/native-model-provider-interaction.js'

/** A narrow lifetime for metadata reads belonging to an initiated inline edit. */
export class NativeEditPreparation {
  private count = 0
  constructor(
    private readonly owner: {
      thread(): string | undefined
      composer(): HTMLElement | undefined
      suspended(): boolean | undefined
      restore(available: boolean): void
      changed(): void
    },
  ) {}

  active(): boolean {
    return this.count > 0
  }
  begin = (): () => void => {
    const thread = this.owner.thread()
    this.count++
    const available = this.owner.suspended()
    if (
      available !== undefined
      && nativeModelProviderInteractionAllowed(this.owner.composer() ?? null, { allowSubmitInertComposer: true })
    ) {
      this.owner.restore(available)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      this.count = Math.max(0, this.count - 1)
      if (this.owner.thread() === thread) this.owner.changed()
    }
  }
}
