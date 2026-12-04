import { createHash, randomUUID } from 'node:crypto'
import { channelClaudeEffort } from '../launcher/channel-acp-effort.js'
import { acquireAcpOwner } from './local-acp-owner.js'
import path from 'node:path'
import type {
  CordisXModelDescriptor,
  CordisXPlatformDiagnostic,
  CordisXPlatformResult,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskControlOutcome,
  CordisXTurnControlOutcome,
  CordisXTurnProjection,
} from '../contracts.js'
import { ChannelAcpSessions } from '../launcher/channel-acp-sessions.js'
import { AGY_NATIVE_PROVIDER, probeAgyNativeModels } from '../launcher/channel-agy-native.js'
import { ChannelConversationStore } from '../launcher/channel-conversation-store.js'
import type { ChannelExternalSession } from '../launcher/channel-external-records.js'
import type { ConfigureIdleModelV1 } from '../platform-creation-settings.js'
import type { LocalPlatformRuntimeConfig, ProviderConnection } from './contracts.js'

const fail = (code: CordisXPlatformDiagnostic['code'], message: string): CordisXPlatformResult<never> => ({
  ok: false,
  error: { code, message },
})
const unavailable = () => fail('adapter-read-only', 'This operation is unavailable for this runtime')
export function localPlatformRuntime(profile: string, composition: string, home: string): LocalPlatformRuntimeConfig {
  const owner = createHash('sha256').update(JSON.stringify([path.resolve(composition), profile])).digest('hex')
  return {
    kind: 'local-acp',
    id: 'agy-local',
    displayName: 'AGY',
    enabled: true,
    stateDirectory: path.join(home, 'platform-runtimes', owner, 'agy'),
  }
}
/** Separately owned Platform sessions. No Channel bindings, delegated agent identities or ambient tool grants. */
export class LocalAcpProvider implements ProviderConnection {
  readonly providerId = 'agy-local'
  readonly generation = randomUUID()
  private readonly lifetime = new AbortController()
  private discovery?: { expires: number; result: ReturnType<typeof probeAgyNativeModels> }
  private constructor(
    private readonly store: ChannelConversationStore,
    private readonly runtime: ChannelAcpSessions,
    private readonly release: () => Promise<void>,
    private readonly env: NodeJS.ProcessEnv,
  ) {}
  static async open(config: LocalPlatformRuntimeConfig, env: NodeJS.ProcessEnv) {
    const owner = await acquireAcpOwner(config.stateDirectory, env)
    return new LocalAcpProvider(owner.store, owner.runtime, owner.release, env)
  }
  status() {
    return {
      providerId: this.providerId,
      generation: this.generation,
      displayName: 'AGY',
      state: 'ready' as const,
      external: false,
      nativeCurrentConnection: false as const,
      rawBridgeExposed: false as const,
    }
  }
  private ref(remoteSessionId: string) {
    return { providerId: this.providerId, remoteSessionId }
  }
  private current(before?: () => boolean) {
    return !this.lifetime.signal.aborted && (!before || before())
  }
  private async catalog() {
    if (this.discovery && this.discovery.expires > Date.now()) return await this.discovery.result
    const result = probeAgyNativeModels({
      platformEfforts: true,
      env: this.env,
      beforeEffect: async () => this.current(),
    })
    this.discovery = { expires: Date.now() + 60_000, result }
    try {
      return await result
    } catch (error) {
      if (this.discovery?.result === result) delete this.discovery
      throw error
    }
  }
  async listModels(): Promise<CordisXPlatformResult<readonly CordisXModelDescriptor[]>> {
    try {
      const catalog = await this.catalog()
      return {
        ok: true,
        value: catalog.models.map(m => ({
          contract: 'cordisx.platform-model/v1',
          schemaVersion: 1,
          ref: { providerId: this.providerId, modelId: m.id },
          hostId: 'agy-local',
          label: m.label,
          isDefault: m.id === catalog.defaultModelId,
          features: [
            'text',
            'configure-idle-model/v1',
            'interrupt-only/v1',
            ...(catalog.efforts?.[m.id]?.length
              ? ['creation-settings/v1', ...catalog.efforts[m.id]!.map(e => 'reasoning-effort/' + e)]
              : []),
          ],
        })),
      }
    } catch {
      return fail('adapter-unavailable', 'AGY did not return a usable model catalog')
    }
  }
  private summary(s: ChannelExternalSession, first?: string): CordisXSessionSummary {
    return {
      contract: 'cordisx.platform-session/v1',
      schemaVersion: 1,
      ref: this.ref(s.id),
      hostId: 'agy-local',
      model: { providerId: this.providerId, modelId: s.model },
      state: s.state === 'ready' ? 'active' : 'unknown',
      cwd: s.cwd,
      ...(first ? { title: first.slice(0, 1000) } : {}),
    }
  }
  async listSessions(input: Parameters<ProviderConnection['listSessions']>[0]) {
    const snapshot = this.store.snapshot()
    const titles = new Map<string, string>()
    for (const turn of Object.values(snapshot.externalTurns ?? {})) {
      if (turn.inputText && !titles.has(turn.sessionId)) titles.set(turn.sessionId, turn.inputText)
    }
    const rows = Object.values(snapshot.externalSessions ?? {}).reverse().map(s => this.summary(s, titles.get(s.id)))
      .filter(
        s =>
          (!input.cwd || s.cwd === input.cwd)
          && (!input.searchTerm || (s.title ?? '').toLowerCase().includes(input.searchTerm.toLowerCase())),
      )
    const start = input.cursor ? rows.findIndex(s => s.ref.remoteSessionId === input.cursor) + 1 : 0
    if (input.cursor && !start) return fail('invalid-request', 'The catalog cursor expired')
    const page = rows.slice(start, start + (input.limit ?? 40))
    return {
      ok: true as const,
      value: {
        sessions: page,
        ...(start + page.length < rows.length ? { nextCursor: page.at(-1)!.ref.remoteSessionId } : {}),
      },
    }
  }
  async readSession(
    ref: Parameters<ProviderConnection['readSession']>[0],
  ): Promise<CordisXPlatformResult<CordisXSessionProjection>> {
    const s = ref.providerId === this.providerId ? this.runtime.record(ref.remoteSessionId) : undefined
    if (!s) return fail('task-not-found', 'This runtime does not own the session')
    const records = Object.values(this.store.snapshot().externalTurns ?? {}).filter(t => t.sessionId === s.id)
    const turns = records.map(
      (t): CordisXTurnProjection => {
        const text = t.text ?? this.runtime.liveOutput(s.id, t.id)
        const running = t.state === 'dispatching' || t.state === 'running'
        return {
          id: t.id,
          state: running
            ? (this.runtime.running(s.id, t.id) ? 'in-progress' : 'unknown')
            : t.code === 'CANCELLED'
            ? 'interrupted'
            : t.state === 'completed'
            ? 'completed'
            : t.state === 'failed'
            ? 'failed'
            : 'unknown',
          items: [
            ...(t.inputText ? [{ id: t.id + '-user', kind: 'user-message' as const, text: t.inputText }] : []),
            ...(text ? [{ id: t.id + '-assistant', kind: 'assistant-message' as const, text }] : []),
          ],
        }
      },
    )
    return { ok: true, value: { ...this.summary(s, records.find(t => t.inputText)?.inputText), turns } }
  }
  async createSession(input: Parameters<ProviderConnection['createSession']>[0], before?: () => boolean) {
    if (
      input.model.providerId !== this.providerId || !path.isAbsolute(input.cwd)
      || input.settings
        && (!input.settings.reasoningEffort || input.settings.disableMcp || input.settings.disableTools
          || input.settings.reviewMcp)
      || input.developerInstructions || input.effort || input.approvalPolicy
    ) return unavailable()
    const catalog = await this.listModels()
    if (!catalog.ok) return catalog
    if (!catalog.value.some(m => m.ref.modelId === input.model.modelId)) {
      return fail('invalid-model', 'AGY no longer advertises the model')
    }
    const effort = input.settings?.reasoningEffort
    if (
      effort
      && (!channelClaudeEffort(effort)
        || !catalog.value.find(m => m.ref.modelId === input.model.modelId)?.features?.includes(
          'reasoning-effort/' + effort,
        ))
    ) return fail('invalid-request', 'The selected model does not offer that thought level')
    const current = () => this.current(before)
    const result = await this.runtime.prepareSwitch({
      platformOwned: true,
      runtime: 'agy',
      providerId: AGY_NATIVE_PROVIDER,
      model: input.model.modelId,
      ...(channelClaudeEffort(effort) ? { effort } : {}),
      cwd: input.cwd,
      operationId: randomUUID(),
      allowed: async () => current(),
      current,
      signal: this.lifetime.signal,
    })
    const s = result.state === 'prepared' ? this.runtime.record(result.sessionId) : undefined
    return s
      ? {
        ok: true as const,
        value: {
          ...this.summary(s),
          ...(effort
            ? { creationSettingsStatus: s.effort === effort ? 'applied' as const : 'unconfirmed' as const }
            : {}),
        },
      }
      : fail('adapter-failure', 'AGY creation could not be confirmed')
  }
  async configureModel(
    input: ConfigureIdleModelV1,
    before?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>> {
    const c = await this.readSession(input.session)
    if (!c.ok) return c
    if (
      input.effort && !channelClaudeEffort(input.effort) || c.value.model.modelId !== input.expectedModelId
      || c.value.state !== 'active'
    ) {
      return fail('invalid-request', 'AGY cannot apply the requested settings')
    }
    const result = await this.runtime.select(
      input.session.remoteSessionId,
      {
        providerId: AGY_NATIVE_PROVIDER,
        model: input.modelId,
        ...(channelClaudeEffort(input.effort) ? { effort: input.effort } : {}),
      },
      async () => this.current(before),
      () => this.current(before),
    )
    const s = this.runtime.record(input.session.remoteSessionId)
    return result.status === 'selected' && s?.model === input.modelId && (!input.effort || s.effort === input.effort)
      ? {
        ok: true,
        value: {
          action: 'configure-model-v1',
          session: this.summary(s),
          ...(input.effort ? { effort: input.effort } : {}),
        },
      }
      : fail('adapter-failure', 'AGY model change could not be confirmed')
  }
  async controlSession(
    input: Parameters<ProviderConnection['controlSession']>[0],
    before?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>> {
    if (input.action === 'configure-model-v1') return await this.configureModel(input, before)
    const c = await this.readSession(input.session)
    if (!c.ok) return c
    if (input.action !== 'continue') return unavailable()
    const result = await this.runtime.resume(input.session.remoteSessionId, async () => this.current(before))
    return result.status === 'ready'
      ? {
        ok: true,
        value: { action: 'continue', session: this.summary(this.runtime.record(input.session.remoteSessionId)!) },
      }
      : fail('adapter-failure', 'AGY could not restore the session')
  }
  async submitTurn(input: Parameters<ProviderConnection['submitTurn']>[0], before?: () => boolean) {
    if (input.operationId || input.operationDigest) return unavailable()
    const c = await this.readSession(input.session)
    if (!c.ok) return c
    if (c.value.state !== 'active' || c.value.turns.some(t => t.state === 'in-progress' || t.state === 'unknown')) {
      return fail('invalid-request', 'The runtime session is busy or requires reconciliation')
    }
    const operationId = randomUUID()
    const res = await this.runtime.start({
      operationId,
      sessionId: input.session.remoteSessionId,
      cwd: c.value.cwd,
      prompt: input.message,
      recordInput: input.message,
      beforeEffect: async () => this.current(before),
      beforeDispatch: () => this.current(before),
      signal: this.lifetime.signal,
    })
    if (res.state !== 'running' || res.sessionId !== input.session.remoteSessionId || !res.turnId) {
      return fail('adapter-failure', 'AGY submission could not be confirmed')
    }
    return {
      ok: true as const,
      value: {
        session: input.session,
        turnId: res.turnId,
        inputReceipt: {
          contract: 'cordisx.platform-input-receipt/v1' as const,
          schemaVersion: 1 as const,
          inputId: operationId,
          session: input.session,
          turnId: res.turnId,
          action: 'submit' as const,
          status: 'accepted' as const,
          expectedItemId: res.turnId + '-user',
        },
      },
    }
  }
  async controlTurn(
    input: Parameters<ProviderConnection['controlTurn']>[0],
    before?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>> {
    if (input.action !== 'interrupt' || input.session.providerId !== this.providerId) return unavailable()
    const r = await this.runtime.interrupt(input.session.remoteSessionId, input.turnId, () => this.current(before))
    return r.status === 'interrupted'
      ? { ok: true, value: { action: 'interrupt', session: input.session, turnId: r.turnId } }
      : fail('adapter-failure', 'AGY interruption could not be confirmed')
  }
  async decideApproval() {
    return unavailable()
  }
  async requestMemberSelfIntroduction() {
    return unavailable()
  }
  async cancelMemberSelfIntroduction() {
    return unavailable()
  }
  async close() {
    this.lifetime.abort()
    await this.release()
  }
}
