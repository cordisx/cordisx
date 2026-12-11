import {
  type ModelPreferencesReadResult,
  type ModelPreferencesSaveRequest,
  type ModelPreferencesSaveResult,
  type ModelServicesClient,
  type ModelServicesReadResult,
  type ModelServicesSaveRequest,
  type ModelServicesSaveResult,
  STANDALONE_MODEL_SERVICES_MARKER,
} from '../model-service-contracts.js'

export type SharedModelServicesClient = ModelServicesClient

const BINDING = '__cordisxModelServicesRequestV1'
const RECEIVER = '__cordisxModelServicesReceiveV1'
const unavailable = (): ModelServicesReadResult => ({ status: 'rejected', code: 'unavailable' })
const unknown = (): ModelServicesSaveResult => ({ status: 'unknown', code: 'result-unknown' })
const preferencesUnavailable = (): ModelPreferencesReadResult => ({
  status: 'unavailable',
  revision: 0,
  preferences: {},
})
const preferencesSaveUnavailable = (): ModelPreferencesSaveResult => ({ status: 'unavailable' })

type StandaloneOperation = 'read' | 'save' | 'preferences-read' | 'preferences-save'
type StandaloneResult =
  | ModelServicesReadResult
  | ModelServicesSaveResult
  | ModelPreferencesReadResult
  | ModelPreferencesSaveResult

declare global {
  var __cordisxModelServicesRequestV1: ((payload: string) => void) | undefined
  var __cordisxModelServicesReceiveV1: ((payload: string) => void) | undefined
}

function fallbackFor(operation: StandaloneOperation, timedOut = false): StandaloneResult {
  if (operation === 'preferences-read') return preferencesUnavailable()
  if (operation === 'preferences-save') return preferencesSaveUnavailable()
  return operation === 'save' && timedOut ? unknown() : unavailable()
}

/** Browser-side transport for the owner's existing write-only model-service store. */
export class StandaloneModelServices implements ModelServicesClient {
  private readonly pending = new Map<string, {
    readonly operation: StandaloneOperation
    readonly resolve: (value: StandaloneResult) => void
    readonly timer: ReturnType<typeof setTimeout>
  }>()
  private closed = false

  private constructor(private readonly binding: (payload: string) => void) {
    globalThis[RECEIVER] = this.receive
  }

  static connect(): StandaloneModelServices | undefined {
    const binding = globalThis[BINDING]
    if (typeof binding !== 'function' || globalThis[RECEIVER] !== undefined) return undefined
    return new StandaloneModelServices(binding)
  }

  get modelServicesAvailable(): boolean {
    return !this.closed
  }

  async modelServicesRead(): Promise<ModelServicesReadResult> {
    return await this.request('read') as ModelServicesReadResult
  }

  async modelServicesSave(request: ModelServicesSaveRequest): Promise<ModelServicesSaveResult> {
    return await this.request('save', request) as ModelServicesSaveResult
  }

  async modelPreferencesRead(): Promise<ModelPreferencesReadResult> {
    return await this.request('preferences-read') as ModelPreferencesReadResult
  }

  async modelPreferencesSave(request: ModelPreferencesSaveRequest): Promise<ModelPreferencesSaveResult> {
    return await this.request('preferences-save', request) as ModelPreferencesSaveResult
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    if (globalThis[RECEIVER] === this.receive) globalThis[RECEIVER] = undefined
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.resolve(fallbackFor(pending.operation, true))
    }
    this.pending.clear()
  }

  private async request(
    operation: StandaloneOperation,
    request?: ModelServicesSaveRequest | ModelPreferencesSaveRequest,
  ): Promise<StandaloneResult> {
    if (this.closed || globalThis[BINDING] !== this.binding) return fallbackFor(operation)
    const requestId = crypto.randomUUID()
    return await new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        resolve(fallbackFor(operation, true))
      }, 60_000)
      this.pending.set(requestId, { operation, resolve, timer })
      try {
        this.binding(JSON.stringify({
          version: 1,
          token: STANDALONE_MODEL_SERVICES_MARKER,
          requestId,
          operation,
          ...(request === undefined ? {} : { request }),
        }))
      } catch {
        clearTimeout(timer)
        this.pending.delete(requestId)
        resolve(fallbackFor(operation))
      }
    })
  }

  private readonly receive = (payload: string): void => {
    let response: Record<string, unknown>
    try {
      response = JSON.parse(payload) as Record<string, unknown>
    } catch {
      return
    }
    if (!response || typeof response.requestId !== 'string') return
    const pending = this.pending.get(response.requestId)
    if (!pending) return
    this.pending.delete(response.requestId)
    clearTimeout(pending.timer)
    const value = response.value !== null && typeof response.value === 'object' && !Array.isArray(response.value)
      ? response.value as Record<string, unknown>
      : undefined
    if (response.ok === true && value) {
      if (pending.operation === 'preferences-read') {
        if (
          (value.status === 'ok' || value.status === 'unavailable')
          && typeof value.revision === 'number'
          && value.preferences !== null && typeof value.preferences === 'object' && !Array.isArray(value.preferences)
        ) {
          pending.resolve(value as unknown as ModelPreferencesReadResult)
          return
        }
        pending.resolve(preferencesUnavailable())
        return
      }
      if (pending.operation === 'preferences-save') {
        if (['saved', 'conflict', 'invalid', 'unavailable'].includes(String(value.status))) {
          pending.resolve(value as unknown as ModelPreferencesSaveResult)
          return
        }
        pending.resolve(preferencesSaveUnavailable())
        return
      }
      const write = pending.operation === 'save'
      if (
        !write && value.status === 'ok' && typeof value.revision === 'string' && Array.isArray(value.services)
      ) {
        pending.resolve(value as unknown as ModelServicesReadResult)
        return
      }
      if (
        write && value.status === 'applied' && value.applies === 'app-restart'
        && typeof value.revision === 'string'
      ) {
        pending.resolve(value as unknown as ModelServicesSaveResult)
        return
      }
      if (!write && value.status === 'rejected' && value.code === 'unavailable') {
        pending.resolve(unavailable())
        return
      }
      if (
        write && value.status === 'rejected'
        && ['unavailable', 'conflict', 'invalid'].includes(String(value.code))
      ) {
        pending.resolve(value as unknown as ModelServicesSaveResult)
        return
      }
    }
    pending.resolve(fallbackFor(pending.operation, true))
  }
}
