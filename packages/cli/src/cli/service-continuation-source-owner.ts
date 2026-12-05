import path from 'node:path'
import { stat } from 'node:fs/promises'
import { ChannelNativeSourceFence } from '../launcher/channel-native-source-fence.js'
import { PlatformContinuationStore } from '../launcher/platform-continuation-store.js'
import { CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1 } from '../platform-continuation.js'
import type { ServicePlatformContinuationAuthority } from './service-codex-platform-continuation.js'

/** Shares the headless app-server's native write fence with the durable Platform intent journal. */
export class ServiceContinuationSourceOwner {
  private journal: Promise<PlatformContinuationStore> | undefined
  private existing?: Promise<boolean>
  private closed = false
  private readonly operations = new Map<string, string>()
  private readonly fence = new ChannelNativeSourceFence(() => false)

  constructor(private readonly directory: string) {}

  openStore = async () => {
    if (this.closed) throw new Error('PLATFORM_CONTINUATION_OWNER_CLOSED')
    if (!this.journal) {
      const opening = PlatformContinuationStore.open(path.join(this.directory, 'platform-continuations.json'))
      this.journal = opening
      void opening.catch(() => {
        if (this.journal === opening) this.journal = undefined
      })
    }
    return await this.journal
  }

  private async existingStore() {
    if (this.journal) return await this.journal
    this.existing ??= stat(path.join(this.directory, 'platform-continuations.json')).then(() => true, error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return false
    })
    return await this.existing ? await this.openStore() : undefined
  }

  async existingState() {
    return await (await this.existingStore())?.load()
  }

  /** Check the journal before each native thread write, including after an owner restart. */
  nativeRequest = async <T>(
    method: string,
    params: Readonly<Record<string, unknown>>,
    send: (markDispatched: () => void) => Promise<T>,
  ): Promise<T> => {
    if (
      typeof params.threadId !== 'string' || ['thread/read', 'thread/items/list', 'thread/turns/list'].includes(method)
    ) {
      return await send(() => {})
    }
    const release = this.fence.enterNative(method, params)
    let dispatched = false
    try {
      const state = await (await this.existingStore())?.load()
      if (
        this.closed
        || state
          && Object.values(state.operations).some(op =>
            (op.state === 'creating' || op.state === 'unknown') && op.source.remoteSessionId === params.threadId
          )
      ) throw new Error('CONTINUATION_PENDING')
      const result = await send(() => {
        dispatched = true
      })
      release()
      return result
    } catch (error) {
      // An indeterminate native write forbids migration for this owner, but does not disable other writes.
      if (!dispatched) release()
      throw error
    }
  }

  runWithSourceFence: ServicePlatformContinuationAuthority['runWithSourceFence'] = async (input, execute) => {
    const id = input.source.remoteSessionId
    const actor = JSON.stringify([input.actor.actorKey, input.actor.pluginId, input.actor.profileId])
    const caller = JSON.stringify([actor, input.operationId])
    const release = this.fence.beginMigration(id)
    if (!release) {
      const active = this.operations.get(id)
      const recorded = (await (await this.existingStore())?.load())?.operations[input.operationId]
      const same = active === caller
        || recorded?.actor === actor && recorded.source.providerId === input.source.providerId
          && recorded.source.remoteSessionId === id
      return {
        ok: true,
        value: same
          ? {
            contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
            operationId: input.operationId,
            state: 'unknown',
          }
          : {
            contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
            operationId: input.operationId,
            state: 'rejected',
            code: 'SOURCE_BUSY',
          },
      }
    }
    this.operations.set(id, caller)
    try {
      const store = await this.openStore()
      const state = await store.load()
      if (store.hasInFlightOrUncertainForSource(state, input.source, input.operationId)) {
        return {
          ok: true,
          value: {
            contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
            operationId: input.operationId,
            state: 'rejected',
            code: 'SOURCE_BUSY',
          },
        }
      }
      return await execute(() => !this.closed && this.fence.isMigrating(input.source.remoteSessionId))
    } finally {
      this.operations.delete(id)
      release()
    }
  }

  async close() {
    this.closed = true
    const store = await this.journal?.catch(() => undefined)
    await store?.close()
  }
}
