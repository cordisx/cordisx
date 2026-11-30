import type { ChannelConversationStore } from './channel-conversation-store.js'

export function channelConsumerBusy(
  state: ReturnType<ChannelConversationStore['snapshot']>,
  claims: number,
  settingsBusy: boolean,
): boolean {
  return claims > 0 || settingsBusy
    || Object.values(state.jobs).some(job =>
      !['completed', 'failed', 'cancelled'].includes(job.state)
      || job.state === 'failed' && job.failureNotice === 'pending'
    )
    || Object.values(state.externalTurns ?? {}).some(turn => !['completed', 'failed'].includes(turn.state))
    || Object.values(state.liveTakeovers ?? {}).some(intent => !['finished', 'abandoned'].includes(intent.state))
    || Object.values(state.continuations ?? {}).some(item =>
      item.intent !== undefined && item.intent.state !== 'completed'
    )
    || Object.values(state.logicalContinuations?.intents ?? {}).some(item =>
      item.state !== 'applied' && item.state !== 'rejected'
    )
    || Object.values(state.taskSettings ?? {}).some(item => item.application !== 'applied')
}

/** A lifecycle pause waits for the current pump and rejects work that cannot be safely retired. */
export class ChannelConsumerLifecycle {
  private paused = false
  private reserving = false
  private activeCallbacks = 0

  constructor(
    private readonly state: {
      readonly pump: () => Promise<void> | undefined
      readonly busy: () => boolean
      readonly resume: () => void
    },
  ) {}

  get suspended(): boolean {
    return this.paused
  }

  /** Only valid while constructing a consumer that has never admitted input. */
  suspendBeforeAdmission(): void {
    if (this.paused || this.reserving || this.activeCallbacks || this.state.pump()) {
      throw new Error('CHANNEL_LIFECYCLE_BUSY')
    }
    this.paused = true
  }

  async suspend(): Promise<void> {
    if (this.paused || this.reserving || this.activeCallbacks) throw new Error('CHANNEL_LIFECYCLE_BUSY')
    this.reserving = true
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const pending = this.state.pump()
      if (pending) {
        await Promise.race([
          pending,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('CHANNEL_LIFECYCLE_BUSY')), 2_000)
            timer.unref()
          }),
        ])
      }
      if (this.activeCallbacks || this.state.pump() || this.state.busy()) throw new Error('CHANNEL_LIFECYCLE_BUSY')
      this.paused = true
    } finally {
      if (timer) clearTimeout(timer)
      this.reserving = false
    }
  }

  resume(): void {
    if (!this.paused) return
    this.paused = false
    this.state.resume()
  }

  enter(): () => void {
    if (this.paused) throw new Error('CHANNEL_LIFECYCLE_BUSY')
    this.activeCallbacks++
    let released = false
    return () => {
      if (!released) this.activeCallbacks--
      released = true
    }
  }

  async callback<T>(action: () => Promise<T>): Promise<T> {
    const release = this.enter()
    try {
      return await action()
    } finally {
      release()
    }
  }
}
