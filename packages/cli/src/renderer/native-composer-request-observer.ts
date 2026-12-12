import type { NativeModelSelectionControl } from './adapter/native-model-provider-seat.js'
import type {
  EffectiveSelection,
  PendingNativeRequest,
  SelectionPatch,
  SelectionSnapshot,
} from './native-model-provider-state.js'
import { nativeThreadBusy, record, string } from './native-model-provider-state.js'

interface ObservedNativeRequest extends PendingNativeRequest {
  readonly turnGeneration: number
}

interface ObservedNativeSubmission {
  readonly method: 'turn/start' | 'turn/steer'
  readonly threadId: string
  readonly navigationGeneration: number
  readonly turnGeneration: number
}

const maxObservedSubmissions = 256

const requestKey = (id: unknown): string | undefined =>
  typeof id === 'string' && id.length > 0
    ? `s:${id}`
    : typeof id === 'number' && Number.isSafeInteger(id)
    ? `n:${id}`
    : undefined

const preDispatchExecutionStateError = (message: Record<string, unknown> | undefined): boolean => {
  const error = record(message?.error)
  return error?.code === -32000 && record(error.data)?.code === 'CX-SEND-EXECUTION-STATE'
}
import { isModelReasoningEffort } from '../model-reasoning-capabilities.js'
import { observeNativeAppServerRequests } from './native-app-server-rpc.js'

interface NativeRequestOwner {
  threadId(): string | undefined
  navigationGeneration(): number
  turnGeneration(): number
  snapshot(): SelectionSnapshot
  busy(): boolean
  setBusy(busy: boolean): void
  advanceTurn(): void
  clearTurnStatusRetry(): void
  scheduleTurnStatusRefresh(threadId: string): void
  publishPatch(patch?: SelectionPatch): void
  refreshSelection(): Promise<void>
  settingsUpdated(patch?: SelectionPatch): void
  receiveOwnRequest(message: Record<string, unknown> | undefined): boolean
  modelControl(): NativeModelSelectionControl | undefined
  confirmEffective(threadId: string, selection: EffectiveSelection): void
  confirmModel(provider: string | undefined, model: string | undefined): void
}

/** The native bridge request/result subscriptions share one owning transport lifetime. */
export class NativeComposerRequestObserver {
  private readonly requests = new Map<string, ObservedNativeRequest>()
  private readonly submissions = new Map<string, ObservedNativeSubmission>()
  private readonly stopAppServerObservation: () => void
  private disposed = false

  constructor(
    private readonly view: Window,
    private readonly hostId: string,
    private readonly owner: NativeRequestOwner,
  ) {
    view.addEventListener('message', this.receive, true)
    view.addEventListener('codex-message-from-view', this.observeNativeRequest as EventListener, true)
    this.stopAppServerObservation = observeNativeAppServerRequests(payload => {
      if (this.disposed) return
      const envelope = record(payload)
      this.observeRequestEnvelope(envelope?.hostId, record(envelope?.request))
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopAppServerObservation()
    this.view.removeEventListener('message', this.receive, true)
    this.view.removeEventListener('codex-message-from-view', this.observeNativeRequest as EventListener, true)
    this.requests.clear()
    this.submissions.clear()
  }

  retireResumes(threadId: string | undefined): void {
    // A later resume or accepted selection supersedes pending native readback for that thread.
    if (threadId === undefined) return
    for (const [id, request] of this.requests) {
      if (request.method === 'thread/resume' && request.threadId === threadId) this.requests.delete(id)
    }
  }

  retireSubmissions(): void {
    const navigation = this.owner.navigationGeneration()
    const threadId = this.owner.threadId()
    for (const [id, submission] of this.submissions) {
      if (submission.navigationGeneration !== navigation || submission.threadId !== threadId) {
        this.submissions.delete(id)
      }
    }
  }

  private readonly observeNativeRequest = (event: CustomEvent<unknown>): void => {
    if (this.disposed) return
    const envelope = record(event.detail)
    if (envelope?.type !== 'mcp-request') return
    this.observeRequestEnvelope(envelope.hostId, record(envelope.request))
  }

  private observeRequestEnvelope(hostId: unknown, request: Record<string, unknown> | undefined): void {
    if (this.disposed || hostId !== this.hostId || request === undefined) return
    const requestId = string(request.id)
    const submissionKey = requestKey(request.id)
    const method = string(request.method)
    const params = record(request.params)
    if (params === undefined) return
    if (requestId !== undefined && (method === 'thread/start' || method === 'thread/resume')) {
      const threadId = string(params.threadId)
      if (method === 'thread/resume') this.retireResumes(threadId)
      const provider = string(params.modelProvider)
      const model = string(params.model)
      this.requests.set(requestId, {
        method,
        navigationGeneration: this.owner.navigationGeneration(),
        turnGeneration: this.owner.turnGeneration(),
        ...(threadId === undefined ? {} : { threadId }),
        ...(provider === undefined ? {} : { provider }),
        ...(model === undefined ? {} : { model }),
        ...(isModelReasoningEffort(
            params.reasoningEffort ?? params.effort ?? record(params.config)?.model_reasoning_effort,
          )
          ? {
            reasoningEffort:
              (params.reasoningEffort ?? params.effort ?? record(params.config)?.model_reasoning_effort) as string,
          }
          : {}),
      })
      return
    }
    if (method === 'turn/start' || method === 'turn/steer') {
      const threadId = string(params.threadId)
      if (threadId === undefined || threadId !== this.owner.threadId()) return
      if (method === 'turn/start') {
        this.owner.clearTurnStatusRetry()
        this.owner.advanceTurn()
        this.owner.setBusy(true)
        this.owner.publishPatch({ threadId, model: string(params.model) ?? this.owner.snapshot().model ?? null })
        this.owner.scheduleTurnStatusRefresh(threadId)
      }
      if (submissionKey !== undefined) {
        this.retireSubmissions()
        this.submissions.delete(submissionKey)
        this.submissions.set(submissionKey, {
          method,
          threadId,
          navigationGeneration: this.owner.navigationGeneration(),
          turnGeneration: this.owner.turnGeneration(),
        })
        while (this.submissions.size > maxObservedSubmissions) {
          const oldest = this.submissions.keys().next().value
          if (oldest === undefined) break
          this.submissions.delete(oldest)
        }
      }
    }
  }

  private readonly receive = (event: MessageEvent<unknown>): void => {
    if (this.disposed || (event.source !== null && event.source !== this.view)) return
    const envelope = record(event.data)
    if (envelope?.hostId !== this.hostId) return
    if (envelope.type === 'mcp-response') {
      const message = record(envelope.message) ?? record(envelope.response)
      this.receiveResponse(message)
      return
    }
    if (envelope.type !== 'mcp-notification') return
    const message = record(envelope.message) ?? record(envelope.notification)
    const method = string(message?.method)
    const params = record(message?.params)
    const threadId = string(params?.threadId) ?? string(record(params?.thread)?.id)
    if (threadId === undefined || threadId !== this.owner.threadId()) return
    if (method === 'turn/started') {
      this.owner.clearTurnStatusRetry()
      this.owner.advanceTurn()
      this.owner.setBusy(true)
      this.owner.scheduleTurnStatusRefresh(threadId)
    } else if (method === 'turn/completed') {
      this.owner.advanceTurn()
      this.owner.setBusy(false)
      this.owner.clearTurnStatusRetry()
    } else if (method === 'thread/status/changed') {
      const status = string(record(params?.status)?.type)
      if (status === 'idle' || status === 'notLoaded' || status === 'systemError') {
        this.owner.advanceTurn()
        this.owner.setBusy(false)
        this.owner.clearTurnStatusRetry()
      } else if (status === 'active') {
        this.owner.clearTurnStatusRetry()
        this.owner.advanceTurn()
        this.owner.setBusy(true)
        this.owner.scheduleTurnStatusRefresh(threadId)
      } else return
    } else if (method === 'thread/settings/updated') {
      // Split-webview Desktop calls this field threadSettings. Keep the legacy
      // shape too, but never adopt another model/provider's effort as this
      // composer's selected setting. The Host still owns routing identity.
      const settings = record(params?.threadSettings) ?? record(params?.settings)
      const snapshot = this.owner.snapshot()
      const effort = settings?.effort ?? settings?.reasoningEffort
      const sameSelection = settings?.model === snapshot.model
        && (settings?.modelProvider === undefined || settings.modelProvider === snapshot.modelProvider)
      const tier = settings?.serviceTier
      const patch: SelectionPatch = {
        ...(sameSelection && isModelReasoningEffort(effort)
          ? { modelProvider: snapshot.modelProvider, model: snapshot.model, reasoningEffort: effort }
          : {}),
        ...(tier === null || tier === 'priority' || tier === 'fast'
          ? { serviceTier: tier === null ? null : 'priority' }
          : {}),
      }
      this.owner.settingsUpdated(Object.keys(patch).length === 0 ? undefined : patch)
      return
    } else return
    this.owner.publishPatch()
    if (!this.owner.busy()) void this.owner.refreshSelection()
  }

  private receiveResponse(message: Record<string, unknown> | undefined): void {
    const submissionKey = requestKey(message?.id)
    const requestId = string(message?.id)
    if (submissionKey === undefined) return
    if (this.owner.receiveOwnRequest(message)) return
    const submission = this.submissions.get(submissionKey)
    if (submission !== undefined) {
      this.submissions.delete(submissionKey)
      if (
        preDispatchExecutionStateError(message)
        && submission.threadId === this.owner.threadId()
        && submission.navigationGeneration === this.owner.navigationGeneration()
        && submission.turnGeneration === this.owner.turnGeneration()
      ) {
        if (submission.method === 'turn/start') {
          this.owner.advanceTurn()
          this.owner.setBusy(false)
          this.owner.clearTurnStatusRetry()
        }
        this.owner.publishPatch({ submissionError: 'CX-SEND-EXECUTION-STATE' })
      }
      return
    }
    if (requestId === undefined) return
    const native = this.requests.get(requestId)
    if (native === undefined) return
    this.requests.delete(requestId)
    if (message?.error !== undefined) return
    const result = record(message?.result)
    const threadId = string(record(result?.thread)?.id)
    const visibleThreadId = this.owner.threadId()
    if (
      threadId === undefined || threadId !== visibleThreadId
      || (native.method === 'thread/resume'
        && (native.threadId !== visibleThreadId || native.navigationGeneration !== this.owner.navigationGeneration()))
    ) return
    const control = this.owner.modelControl()
    if (native.turnGeneration === this.owner.turnGeneration()) {
      const resumedBusy = nativeThreadBusy(record(result?.thread) ?? {})
      if (resumedBusy !== undefined) {
        this.owner.setBusy(resumedBusy)
        if (resumedBusy) this.owner.scheduleTurnStatusRefresh(threadId)
        else this.owner.clearTurnStatusRetry()
      } else if (native.method === 'thread/start') {
        this.owner.setBusy(false)
      }
    }
    const provider = string(record(result?.thread)?.modelProvider) ?? string(result?.modelProvider) ?? native.provider
    const model = string(record(result?.thread)?.model) ?? string(result?.model) ?? native.model ?? control?.model
    const receipt = result?.reasoningEffort ?? record(result?.thread)?.reasoningEffort
    const reasoningEffort = isModelReasoningEffort(receipt)
      ? receipt
      : native.reasoningEffort ?? control?.reasoningEffort ?? this.owner.snapshot().reasoningEffort
    this.owner.confirmEffective(threadId, {
      ...(provider === undefined ? {} : { providerId: provider }),
      ...(model === undefined ? {} : { model }),
    })
    this.owner.confirmModel(provider, model)
    this.owner.publishPatch({
      available: control !== undefined,
      threadId,
      modelProvider: provider ?? null,
      model: model ?? null,
      reasoningEffort: reasoningEffort ?? null,
      reasoningEfforts: control?.reasoningEfforts ?? null,
      error: null,
    })
  }
}
