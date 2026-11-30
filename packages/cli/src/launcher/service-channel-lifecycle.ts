import { isDeepStrictEqual } from 'node:util'
import type { CordisXConfigPlugin } from './config.js'
import { ChannelStopPreconditionError, type LocalChannelService } from './channel-service.js'
import type { ChannelConversationConsumer } from './channel-conversation-consumer.js'
import {
  ChannelLifecycleUnavailable,
  type PluginRuntimeMutation,
  type PluginRuntimePreflight,
} from './plugin-lifecycle-model.js'
import type { CordisXPluginActivationItemV1, CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'

const selected = (record: CordisXPluginActivationRecordV1) => record.plugins.find(item => item.id === 'channel')
const artifact = ({ enabled: _enabled, moduleGeneration: _generation, ...rest }: CordisXPluginActivationItemV1) => rest

/** Retains the Channel consumer and core runtime while an installed artifact is toggled. */
export class ServiceChannelLifecycle {
  private transaction: {
    readonly id: string
    readonly previous: CordisXPluginActivationItemV1
    readonly candidate: CordisXPluginActivationItemV1
    readonly previousPlugin: CordisXConfigPlugin
    readonly plugin: CordisXConfigPlugin
    readonly generation?: string
    state: 'staged' | 'switching' | 'published'
    previousConfiguration?: unknown
  } | undefined
  private onFinalized?: (plugin: CordisXConfigPlugin) => Promise<void>
  private current: CordisXConfigPlugin

  constructor(
    private readonly input: {
      readonly plugin: CordisXConfigPlugin
      readonly service: LocalChannelService
      readonly consumer: ChannelConversationConsumer
      readonly resolve: (active: CordisXPluginActivationRecordV1) => Promise<CordisXConfigPlugin | undefined>
      readonly readConfiguration: () => Promise<unknown>
    },
  ) {
    this.current = input.plugin
  }

  bindFinalization(handler: (plugin: CordisXConfigPlugin) => Promise<void>): void {
    if (this.onFinalized) throw new Error('Channel lifecycle is already bound')
    this.onFinalized = handler
  }

  /** The owner uses this only to verify the current service generation. */
  currentPlugin(): CordisXConfigPlugin {
    return this.current
  }

  preflight(input: PluginRuntimePreflight): void {
    const previous = selected(input.previous), candidate = selected(input.candidate)
    if (isDeepStrictEqual(previous, candidate)) return
    const installed = this.current.package
    if (
      !this.onFinalized || !installed || !previous || !candidate || previous.enabled === candidate.enabled
      || !isDeepStrictEqual(artifact(previous), artifact(candidate))
      || previous.digest !== installed.digest || previous.version !== installed.version
      || previous.moduleGeneration !== installed.moduleGeneration || previous.enabled !== this.current.enabled
    ) throw new ChannelLifecycleUnavailable('artifact')
  }

  /** Owner-only eligibility check; lifecycle preflight remains authoritative. */
  canSwitch(input: PluginRuntimePreflight): boolean {
    try {
      this.preflight(input)
      return !isDeepStrictEqual(selected(input.previous), selected(input.candidate))
    } catch {
      return false
    }
  }

  async stage(input: PluginRuntimeMutation): Promise<void> {
    const previous = selected(input.previous), candidate = selected(input.candidate)
    if (isDeepStrictEqual(previous, candidate)) return
    this.preflight(input)
    if (this.transaction || !previous || !candidate) throw new Error('Channel lifecycle is busy')
    const plugin = await this.input.resolve(input.candidate)
    if (
      !plugin?.package || plugin.enabled !== candidate.enabled || plugin.source !== this.current.source
      || plugin.package.digest !== candidate.digest || plugin.package.moduleGeneration !== candidate.moduleGeneration
    ) throw new Error('Channel lifecycle candidate is unavailable')
    const generation = this.input.service.generation()
    if (previous.enabled) {
      if (!generation || this.input.consumer.lifecycle.suspended) throw new Error('Channel lifecycle is stale')
      await this.input.consumer.lifecycle.suspend()
    } else if (generation || !this.input.consumer.lifecycle.suspended) {
      throw new Error('Channel lifecycle is stale')
    }
    this.transaction = {
      id: input.transactionId,
      previous,
      candidate,
      previousPlugin: this.current,
      plugin,
      ...(generation === undefined ? {} : { generation }),
      state: 'staged',
    }
  }

  async publish(id: string): Promise<void> {
    const tx = this.transaction
    if (!tx || tx.id !== id || tx.state !== 'staged') throw new Error('Channel lifecycle is not staged')
    if (tx.previous.enabled) {
      if (this.input.service.generation() !== tx.generation) throw new Error('Channel lifecycle is stale')
      tx.state = 'switching'
      try {
        tx.previousConfiguration = await this.input.service.stop(tx.generation)
      } catch (error) {
        if (error instanceof ChannelStopPreconditionError) tx.state = 'staged'
        throw error
      }
    } else {
      const configuration = await this.input.readConfiguration()
      tx.state = 'switching'
      await this.input.service.start(configuration)
    }
    tx.state = 'published'
  }

  async finalize(id: string): Promise<void> {
    const tx = this.transaction
    if (!tx || tx.id !== id || tx.state !== 'published' || !this.onFinalized) {
      throw new Error('Channel lifecycle is not published')
    }
    await this.onFinalized(tx.plugin)
    this.current = tx.plugin
    this.transaction = undefined
    if (tx.candidate.enabled) this.input.consumer.lifecycle.resume()
  }

  async rollback(id: string): Promise<void> {
    const tx = this.transaction
    if (!tx || tx.id !== id) return
    if (tx.state === 'switching') throw new Error('Channel transport state is uncertain')
    if (tx.state === 'published') {
      if (tx.previous.enabled) {
        await this.input.service.start(tx.previousConfiguration)
        if (!this.onFinalized) throw new Error('Channel management is unavailable')
        await this.onFinalized(tx.previousPlugin)
      } else await this.input.service.stop(this.input.service.generation())
    }
    this.transaction = undefined
    if (tx.previous.enabled) this.input.consumer.lifecycle.resume()
  }

  async abort(id: string): Promise<void> {
    await this.rollback(id)
  }
}
