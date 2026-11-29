import type { ChannelManagerActionResult } from '../launcher/channel-manager-api.js'
import { consumeExecutionDefaultsClick } from './execution-defaults-review.js'

type SignExecutionDefaults = (requestId: string, settings: unknown, expectedRevision: number) => Promise<unknown>
const executionSigners = new WeakMap<BrowserChannelActionsBridge, SignExecutionDefaults>()

export function createRuntimeChannelActions(
  metadata: Pick<import('./runtime-shared.js').CordisXRuntimeMetadata, 'channelActionsBridgeToken' | 'hostKind'>,
  signer?: SignExecutionDefaults,
): BrowserChannelActionsBridge | undefined {
  return metadata.channelActionsBridgeToken === undefined
    ? undefined
    : BrowserChannelActionsBridge.connect(
      metadata.channelActionsBridgeToken,
      metadata.hostKind === 'standalone',
      signer,
    )
}

const BINDING = '__cordisxChannelActionsRequestV1'
const RECEIVER = '__cordisxChannelActionsReceiveV1'

declare global {
  // eslint-disable-next-line no-var
  var __cordisxChannelActionsRequestV1: ((payload: string) => void) | undefined
  // eslint-disable-next-line no-var
  var __cordisxChannelActionsReceiveV1: ((payload: string) => void) | undefined
}

/** Token-bound browser client for the narrow launcher-owned Channel action API. */
export class BrowserChannelActionsBridge {
  private readonly pending = new Map<string, {
    readonly resolve: (value: ChannelManagerActionResult) => void
    readonly reject: (error: Error) => void
    readonly timer: ReturnType<typeof setTimeout>
  }>()

  private constructor(private readonly token: string, private readonly standalone: boolean) {
    globalThis[RECEIVER] = payload => {
      let value: { requestId?: unknown; ok?: unknown; value?: unknown }
      try {
        value = JSON.parse(payload) as typeof value
      } catch {
        return
      }
      if (typeof value.requestId !== 'string') return
      const pending = this.pending.get(value.requestId)
      if (pending === undefined) return
      this.pending.delete(value.requestId)
      clearTimeout(pending.timer)
      if (value.ok === true && value.value !== undefined) pending.resolve(value.value as ChannelManagerActionResult)
      else pending.reject(new Error('channel-action-unavailable'))
    }
  }

  static connect(token: string, standalone = false, signer?: SignExecutionDefaults): BrowserChannelActionsBridge {
    const bridge = new BrowserChannelActionsBridge(token, standalone)
    if (signer) executionSigners.set(bridge, signer)
    return bridge
  }

  async run(action: string, input: Record<string, unknown>): Promise<ChannelManagerActionResult> {
    return await this.request(action, input)
  }

  get executionReviewAvailable(): boolean {
    return executionSigners.has(this)
  }

  async runReviewedExecutionDefaults(
    input: Record<string, unknown>,
    event: Event | undefined,
  ): Promise<ChannelManagerActionResult> {
    const sign = executionSigners.get(this)
    if (!sign || !consumeExecutionDefaultsClick(event, input)) throw new Error('EXECUTION_SETTINGS_UNAVAILABLE')
    return await this.request('execution-defaults-set', input, sign)
  }

  private async request(
    action: string,
    input: Record<string, unknown>,
    sign?: SignExecutionDefaults,
  ): Promise<ChannelManagerActionResult> {
    const binding = globalThis[BINDING]
    if (typeof binding !== 'function') throw new Error('channel-action-unavailable')
    const requestId = typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const proof = sign ? await sign(requestId, input.settings, Number(input.expectedRevision)) : undefined
    return await new Promise<ChannelManagerActionResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error('channel-action-timeout'))
      }, this.standalone && (action === 'enable' || action === 'disable' || action === 'reconnect') ? 75_000 : 5_000)
      this.pending.set(requestId, { resolve, reject, timer })
      try {
        binding(
          JSON.stringify({ version: 1, token: this.token, requestId, action, ...input, ...(sign ? { proof } : {}) }),
        )
      } catch (error) {
        this.pending.delete(requestId)
        clearTimeout(timer)
        reject(error)
      }
    })
  }
}
