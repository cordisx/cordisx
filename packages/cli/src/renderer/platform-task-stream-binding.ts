import type {
  CordisXStreamSubscribeAuth,
  CordisXTaskStreamEvent,
  CordisXTaskStreamSubscribeRequest,
  CordisXTaskStreamSubscribeResult,
} from '../platform-task-stream.js'

export interface HostTaskStreamSubscribeBindingInput {
  readonly request: CordisXTaskStreamSubscribeRequest
  readonly listener: (event: CordisXTaskStreamEvent) => void
  readonly auth?: CordisXStreamSubscribeAuth
  readonly refreshAuth?: () => Promise<CordisXStreamSubscribeAuth | undefined>
}

declare global {
  var __cordisxPlatformTaskStreamSubscribeV1:
    | ((input: HostTaskStreamSubscribeBindingInput) => Promise<CordisXTaskStreamSubscribeResult>)
    | undefined
}

/** Browser-side bridge for Host-owned real-time task event WebSocket streaming (`/api/renderer/stream`). */
export class BrowserPlatformTaskStreamBridge {
  private closed = false

  private constructor(
    private readonly subscribeFn: NonNullable<typeof globalThis.__cordisxPlatformTaskStreamSubscribeV1>,
  ) {}

  static connect(): BrowserPlatformTaskStreamBridge | undefined {
    const subscribeFn = globalThis.__cordisxPlatformTaskStreamSubscribeV1
    return typeof subscribeFn === 'function' ? new BrowserPlatformTaskStreamBridge(subscribeFn) : undefined
  }

  async subscribe(input: HostTaskStreamSubscribeBindingInput): Promise<CordisXTaskStreamSubscribeResult> {
    if (this.closed) {
      return { ok: false, error: { code: 'unavailable', message: 'Task stream bridge is closed' } }
    }
    return await this.subscribeFn(input)
  }

  dispose(): void {
    this.closed = true
  }
}
