import type {
  CordisXModelDescriptor,
  CordisXPlatformResult,
  CordisXSessionProjection,
  CordisXTaskControlOutcome,
} from '../platform-contracts.js'
import type { PlatformFastModeChangeV1 } from '@cordisx/protocol/platform-fast-mode/v1'
import { HeadlessSettingsObserver } from '../launcher/headless-settings-observer.js'
import type { CodexAppServerRpc } from './codex-app-server.js'

type Settings = { model?: unknown; modelProvider?: unknown; serviceTier?: unknown }
export function readFastMode(settings: Settings, provider: string, model: string) {
  if (settings.model !== model || settings.modelProvider !== provider) return undefined
  if (settings.serviceTier === 'priority') return true
  if (settings.serviceTier === null || settings.serviceTier === 'default') return false
  return undefined
}

/** Connection-scoped observations. Never restore a speed claim from the caller's saved preference. */
export class SessionSpeedObservations {
  private readonly seen = new Map<string, { settings: Settings; sequence: number }>()
  private sequence = 0
  private evictedThrough = 0
  revision() {
    return this.sequence
  }
  forget(id: string) {
    this.remember(id, {})
  }
  remember(id: string, settings: Settings, since?: number) {
    if (since !== undefined && (this.seen.get(id)?.sequence ?? this.evictedThrough) > since) return
    this.seen.delete(id)
    this.seen.set(id, {
      sequence: ++this.sequence,
      settings: {
        model: typeof settings.model === 'string' && settings.model.length <= 512 ? settings.model : undefined,
        modelProvider: typeof settings.modelProvider === 'string' && settings.modelProvider.length <= 128
          ? settings.modelProvider
          : undefined,
        serviceTier:
          settings.serviceTier === 'priority' || settings.serviceTier === 'default' || settings.serviceTier === null
            ? settings.serviceTier
            : undefined,
      },
    })
    if (this.seen.size > 512) {
      const [oldest, row] = this.seen.entries().next().value!
      this.evictedThrough = Math.max(this.evictedThrough, row.sequence)
      this.seen.delete(oldest)
    }
  }
  read(id: string, provider: string, model: string) {
    const row = this.seen.get(id)
    return row && readFastMode(row.settings, provider, model)
  }
}

export async function configureFastMode(input: PlatformFastModeChangeV1, options: {
  rpc: CodexAppServerRpc
  provider: string
  model: string
  models(): Promise<CordisXPlatformResult<readonly CordisXModelDescriptor[]>>
  read(): Promise<CordisXPlatformResult<CordisXSessionProjection>>
  observations: SessionSpeedObservations
  beforeEffect?: () => boolean
}): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>> {
  const available = await options.models()
  if (!available.ok) return available
  if (
    !options.rpc.subscribeNotifications
    || !available.value.some(m =>
      m.ref.providerId === input.session.providerId && m.ref.modelId === input.expectedModelId
      && m.features?.includes('fast-mode/v1')
    )
  ) return { ok: false, error: { code: 'invalid-model', message: 'This model service does not support Fast mode' } }
  const id = input.session.remoteSessionId, observer = new HeadlessSettingsObserver(options.rpc)
  let changed = false
  const unlisten = options.rpc.subscribeNotifications((method, data) => {
    const event = data as { threadId?: unknown; status?: { type?: unknown } } | null
    if (
      event?.threadId === id && (method === 'turn/started' || method === 'thread/closed'
        || method === 'thread/status/changed' && event.status?.type !== 'idle')
    ) changed = true
  })
  try {
    const revision = observer.revision(id)
    const current = await options.read()
    if (!current.ok) return current
    if (
      current.value.model.modelId !== input.expectedModelId || current.value.state !== 'active'
      || current.value.connectionState === 'resume-required' || current.value.turns.some(t =>
        t.state === 'in-progress' || t.state === 'unknown'
      )
    ) {
      return {
        ok: false,
        error: { code: 'invalid-request', message: 'The session is unavailable, busy, or its model changed' },
      }
    }
    const snapshot = await options.rpc.request<
      { thread?: { id?: unknown; model?: unknown; modelProvider?: unknown; status?: { type?: unknown } } }
    >(
      'thread/read',
      { threadId: id, includeTurns: false },
    )
    if (
      snapshot.thread?.id !== id || snapshot.thread.modelProvider !== options.provider
      || snapshot.thread.model !== options.model || snapshot.thread.status?.type !== 'idle' || changed
    ) {
      return { ok: false, error: { code: 'invalid-request', message: 'The live session or its speed target changed' } }
    }
    options.observations.forget(id)
    await options.rpc.request(
      'thread/settings/update',
      { threadId: id, serviceTier: input.fastMode ? 'priority' : null },
      undefined,
      () => !changed && observer.revision(id) === revision && (options.beforeEffect?.() ?? true),
    )
    const observed = await observer.wait(id, revision)
    if (observed && readFastMode(observed, options.provider, options.model) === input.fastMode) {
      const session = await options.read()
      if (
        session.ok && session.value.model.modelId === input.expectedModelId && session.value.fastMode === input.fastMode
      ) {
        const {
          turns: _turns,
          pendingQuestions: _questions,
          connectionState: _state,
          executionPolicy: _policy,
          ...summary
        } = session.value
        return { ok: true, value: { action: 'configure-fast-mode-v1', session: summary } }
      }
    }
    return {
      ok: false,
      error: { code: 'adapter-failure', message: 'The effective Fast mode setting could not be confirmed' },
    }
  } finally {
    unlisten()
    observer.close()
  }
}
