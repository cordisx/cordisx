import { assertAgyGatewayPolicy } from '../cli/terminal-agy-policy.js'
import { createHash, randomUUID } from 'node:crypto'
import {
  CHANNEL_ACP_EFFORTS,
  CHANNEL_CLAUDE_EFFORTS,
  CHANNEL_DSH_EFFORTS,
  channelAcpEffort,
} from '../launcher/channel-acp-effort.js'
import { parseModelReasoningCapabilities } from '../model-reasoning-capabilities.js'
import { loadHomeConfig } from '../config/home-config.js'
import { channelExternalServices } from '../launcher/channel-external-catalog.js'
import { checkTerminalClient } from '../cli/terminal-client-check.js'
import { prepareSharedTerminalService } from '../cli/terminal-shared-service.js'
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
import { channelExternalRuntimeLabel, type ChannelExternalSession } from '../launcher/channel-external-records.js'
import type { ConfigureIdleModelV1 } from '../platform-creation-settings.js'
import type { LocalPlatformRuntimeConfig, ProviderConnection } from './contracts.js'
import { acpFileInputs, acpStagedInputs } from './acp-turn-files.js'

const fail = (code: CordisXPlatformDiagnostic['code'], message: string): CordisXPlatformResult<never> => ({
  ok: false,
  error: { code, message },
})
const unavailable = () => fail('adapter-read-only', 'This operation is unavailable for this runtime')

const inFlightClientChecks = new Map<string, Promise<string>>()

function checkTerminalClientCoalesced(
  executable: string,
  options: Parameters<typeof checkTerminalClient>[1],
): Promise<string> {
  const key = JSON.stringify([
    executable,
    options.client ?? '',
    options.requireDshProjection === true,
    options.requireAgyAcpGateway === true,
    options.env.PATH ?? options.env.Path ?? '',
  ])
  const existing = inFlightClientChecks.get(key)
  if (existing) return existing
  const pending = checkTerminalClient(executable, options).finally(() => {
    if (inFlightClientChecks.get(key) === pending) inFlightClientChecks.delete(key)
  })
  inFlightClientChecks.set(key, pending)
  return pending
}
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
  readonly acceptsTurnFiles = true as const
  readonly providerId: string
  readonly generation = randomUUID()
  private readonly lifetime = new AbortController()
  private discovery?: { expires: number; result: ReturnType<typeof probeAgyNativeModels> }
  private constructor(
    private readonly store: ChannelConversationStore,
    private readonly runtime: ChannelAcpSessions,
    private readonly release: () => Promise<void>,
    private readonly env: NodeJS.ProcessEnv,
    private readonly config: LocalPlatformRuntimeConfig,
    private readonly managedModels: (
      id: string,
    ) => Promise<
      readonly { readonly id: string; readonly label: string; readonly reasoningCapabilities?: unknown }[] | undefined
    >,
  ) {
    this.providerId = config.id
  }
  static async open(config: LocalPlatformRuntimeConfig, env: NodeJS.ProcessEnv) {
    if (config.runtime && (!config.serviceId || !config.configPath)) throw Error('LOCAL_RUNTIME_CONFIG_INVALID')
    const owner = await acquireAcpOwner(
      config.stateDirectory,
      env,
      config.runtime
        ? { runtime: config.runtime, providerId: config.serviceId!, configPath: config.configPath! }
        : {},
    )
    return new LocalAcpProvider(owner.store, owner.runtime, owner.release, env, config, owner.managedModels)
  }
  status() {
    return {
      providerId: this.providerId,
      generation: this.generation,
      displayName: this.config.displayName,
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
      if (this.config.runtime && this.config.serviceId && this.config.configPath) {
        const runtime = this.config.runtime
        const config = await loadHomeConfig(this.config.configPath)
        const selected = channelExternalServices(config, runtime).find(service =>
          service.providerId === this.config.serviceId
        )
        const managed = !selected && (runtime === 'dsh' || runtime === 'agy')
          ? await this.managedModels(this.config.serviceId)
          : undefined
        if (!selected && !managed) return fail('adapter-unavailable', 'The runtime service is not configured')
        await checkTerminalClientCoalesced(runtime === 'claude-code' ? 'claude-agent-acp' : runtime, {
          cwd: this.config.stateDirectory,
          env: this.env,
          client: runtime,
          ...(runtime === 'dsh' ? { requireDshProjection: true } : {}),
          ...(runtime === 'agy' ? { requireAgyAcpGateway: true } : {}),
        })
        if (runtime === 'agy') {
          await assertAgyGatewayPolicy({
            platform: process.platform,
            homeDir: this.env.HOME ?? '',
            env: this.env,
            surface: 'acp',
          })
        }
        const models = managed
          ? (runtime === 'agy' ? managed.filter(model => !/[\r\n\0,]/u.test(model.id)) : managed)
          : selected!.models.filter(model => {
            try {
              return !!prepareSharedTerminalService(config, runtime, this.config.serviceId!, model.id, this.env, 'acp')
            } catch {
              return false
            }
          })
        return {
          ok: true,
          value: models.map((model, index) => {
            const caps = runtime === 'agy' || runtime === 'dsh'
              ? parseModelReasoningCapabilities(
                'reasoningCapabilities' in model ? model.reasoningCapabilities : undefined,
              )
              : undefined
            const allowedEfforts: readonly string[] = runtime === 'dsh' ? CHANNEL_DSH_EFFORTS : CHANNEL_ACP_EFFORTS
            const modelEfforts = caps ? caps.efforts.filter(e => allowedEfforts.includes(e)) : []
            const defaultEffort = caps?.defaultEffort && modelEfforts.includes(caps.defaultEffort)
              ? caps.defaultEffort
              : undefined
            return {
              contract: 'cordisx.platform-model/v1' as const,
              schemaVersion: 1 as const,
              ref: { providerId: this.providerId, modelId: model.id },
              hostId: this.providerId,
              label: model.label,
              isDefault: index === 0,
              features: [
                'text',
                'turn-input-files/v1',
                'turn-input-images-attempt/v1',
                'configure-idle-model/v1',
                'interrupt-only/v1',
                ...(runtime === 'claude-code'
                  ? ['creation-settings/v1', ...CHANNEL_CLAUDE_EFFORTS.map(e => 'reasoning-effort/' + e)]
                  : modelEfforts.length > 0
                  ? [
                    'creation-settings/v1',
                    ...modelEfforts.map(e => 'reasoning-effort/' + e),
                    ...(defaultEffort ? ['default-reasoning-effort/' + defaultEffort] : []),
                  ]
                  : []),
              ],
            }
          }),
        }
      }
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
            'turn-input-files/v1',
            'turn-input-images-attempt/v1',
            'configure-idle-model/v1',
            'interrupt-only/v1',
            ...(catalog.efforts?.[m.id]?.length
              ? ['creation-settings/v1', ...catalog.efforts[m.id]!.map(e => 'reasoning-effort/' + e)]
              : []),
          ],
        })),
      }
    } catch {
      return fail('adapter-unavailable', `${this.config.displayName} did not return a usable model catalog`)
    }
  }
  private summary(s: ChannelExternalSession, first?: string): CordisXSessionSummary {
    return {
      contract: 'cordisx.platform-session/v1',
      schemaVersion: 1,
      ...(s.effort ? { reasoningEffort: s.effort } : {}),
      ref: this.ref(s.id),
      hostId: this.providerId,
      runtimeId: s.runtime,
      runtimeLabel: channelExternalRuntimeLabel(s.runtime),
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
  private readonly pendingInstructions = new Map<string, string>()

  async createSession(input: Parameters<ProviderConnection['createSession']>[0], before?: () => boolean) {
    if (
      input.model.providerId !== this.providerId || !path.isAbsolute(input.cwd)
      || input.settings
        && (input.settings.schemaVersion !== 1 || !input.settings.reasoningEffort || input.settings.disableMcp
          || input.settings.disableTools
          || input.settings.reviewMcp)
      || input.effort
    ) return unavailable()
    const catalog = await this.listModels()
    if (!catalog.ok) return catalog
    if (!catalog.value.some(m => m.ref.modelId === input.model.modelId)) {
      return fail('invalid-model', 'The runtime no longer advertises the model')
    }
    const effort = input.settings?.reasoningEffort
    if (
      effort
      && (!channelAcpEffort(effort)
        || !catalog.value.find(m => m.ref.modelId === input.model.modelId)?.features?.includes(
          'reasoning-effort/' + effort,
        ))
    ) return fail('invalid-request', 'The selected model does not offer that thought level')
    const current = () => this.current(before)
    const result = await this.runtime.prepareSwitch({
      platformOwned: true,
      runtime: this.config.runtime ?? 'agy',
      providerId: this.config.serviceId ?? AGY_NATIVE_PROVIDER,
      model: input.model.modelId,
      ...(channelAcpEffort(effort) ? { effort } : {}),
      cwd: input.cwd,
      operationId: randomUUID(),
      allowed: async () => current(),
      current,
      signal: this.lifetime.signal,
    })
    const s = result.state === 'prepared' ? this.runtime.record(result.sessionId) : undefined
    if (s && input.developerInstructions?.trim()) {
      this.pendingInstructions.set(s.id, input.developerInstructions.trim())
    }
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
      : fail('adapter-failure', 'Runtime creation could not be confirmed')
  }
  async configureModel(
    input: ConfigureIdleModelV1,
    before?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>> {
    const c = await this.readSession(input.session)
    if (!c.ok) return c
    if (
      input.effort && !channelAcpEffort(input.effort) || c.value.model.modelId !== input.expectedModelId
      || c.value.state !== 'active'
    ) {
      return fail('invalid-request', 'The runtime cannot apply the requested settings')
    }
    const result = await this.runtime.select(
      input.session.remoteSessionId,
      {
        providerId: this.config.serviceId ?? AGY_NATIVE_PROVIDER,
        model: input.modelId,
        ...(channelAcpEffort(input.effort) ? { effort: input.effort } : {}),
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
      : fail('adapter-failure', 'Runtime model change could not be confirmed')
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
      : fail('adapter-failure', 'The runtime could not restore the session')
  }
  async submitTurn(input: Parameters<ProviderConnection['submitTurn']>[0], before?: () => boolean) {
    if (input.operationId || input.operationDigest) return unavailable()
    const c = await this.readSession(input.session)
    if (!c.ok) return c
    if (c.value.state !== 'active' || c.value.turns.some(t => t.state === 'in-progress' || t.state === 'unknown')) {
      return fail('invalid-request', 'The runtime session is busy or requires reconciliation')
    }
    if (input.files && input.stagedAttachments?.length) {
      return fail('invalid-request', 'Cannot combine legacy files with staged attachments')
    }
    if (input.files && c.value.model.modelId !== input.files.expectedModelId) {
      return fail('invalid-request', 'The selected model changed before file submission')
    }
    const prepared = input.files ? acpFileInputs(input.message, input.files) : undefined
    if (input.files && !prepared) return fail('invalid-request', 'Invalid turn files')
    const staged = !input.files && (input.stagedAttachments?.length || input.fileReferences?.length)
      ? await acpStagedInputs({
        message: input.message,
        ...(input.stagedAttachments ? { stagedAttachments: input.stagedAttachments } : {}),
        ...(input.fileReferences ? { fileReferences: input.fileReferences } : {}),
      })
      : undefined
    if (staged && !staged.ok) return fail('invalid-request', staged.message)
    const legacyWithRefs = prepared && input.fileReferences?.length
      ? await acpStagedInputs({ message: prepared.prompt, fileReferences: input.fileReferences })
      : undefined
    if (legacyWithRefs && !legacyWithRefs.ok) return fail('invalid-request', legacyWithRefs.message)
    const operationId = randomUUID()
    const basePrompt = legacyWithRefs?.ok
      ? legacyWithRefs.prompt
      : staged?.ok
      ? staged.prompt
      : prepared?.prompt ?? input.message
    const instructions = this.pendingInstructions.get(input.session.remoteSessionId)
    if (instructions !== undefined) this.pendingInstructions.delete(input.session.remoteSessionId)
    const res = await this.runtime.start({
      operationId,
      sessionId: input.session.remoteSessionId,
      cwd: c.value.cwd,
      prompt: instructions ? `${instructions}\n\n${basePrompt}` : basePrompt,
      recordInput: staged?.ok ? staged.recordInput : prepared?.recordInput ?? input.message,
      ...(prepared?.images.length ? { images: prepared.images, attemptImages: true as const } : {}),
      beforeEffect: async () => this.current(before),
      beforeDispatch: () => this.current(before),
      signal: this.lifetime.signal,
    })
    if (res.state !== 'running' || res.sessionId !== input.session.remoteSessionId || !res.turnId) {
      return fail('adapter-failure', 'Runtime submission could not be confirmed')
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
      : fail('adapter-failure', 'Runtime interruption could not be confirmed')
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
