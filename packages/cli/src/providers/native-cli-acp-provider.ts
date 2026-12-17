import { randomUUID } from 'node:crypto'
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
import type { ConfigureIdleModelV1 } from '../platform-creation-settings.js'
import { acpFileInputs, acpStagedInputs } from './acp-turn-files.js'
import type { NativeCliRuntimeConfig, ProviderConnection } from './contracts.js'
import {
  acquireNativeCliAcpOwner,
  NATIVE_CLI_ALLOWED_EFFORTS,
  nativeAidenRuntime,
  nativeClaudeCodeRuntime,
  type NativeCliAcpSharedOwner,
  type StoredNativeCliSession,
} from './native-cli-acp-owner.js'

export { acquireNativeCliAcpOwner, nativeAidenRuntime, nativeClaudeCodeRuntime, type NativeCliAcpSharedOwner }

const fail = (code: CordisXPlatformDiagnostic['code'], message: string): CordisXPlatformResult<never> => ({
  ok: false,
  error: { code, message },
})
const unavailable = () => fail('adapter-read-only', 'This operation is unavailable for this runtime')

export class NativeCliAcpProvider implements ProviderConnection {
  readonly acceptsTurnFiles = true as const
  readonly providerId: string
  readonly generation = randomUUID()
  private readonly lifetime = new AbortController()

  private constructor(
    private readonly owner: NativeCliAcpSharedOwner,
    private readonly releaseOwner: () => Promise<void>,
    private readonly config: NativeCliRuntimeConfig,
  ) {
    this.providerId = config.id
  }

  static async open(config: NativeCliRuntimeConfig, env: NodeJS.ProcessEnv): Promise<NativeCliAcpProvider> {
    const { owner, release } = await acquireNativeCliAcpOwner(config, env)
    return new NativeCliAcpProvider(owner, release, config)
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

  private current(before?: () => boolean): boolean {
    return !this.lifetime.signal.aborted && (!before || before())
  }

  private summary(s: StoredNativeCliSession): CordisXSessionSummary {
    return {
      contract: 'cordisx.platform-session/v1',
      schemaVersion: 1,
      ref: { providerId: this.providerId, remoteSessionId: s.id },
      hostId: this.providerId,
      runtime: s.runtime,
      runtimeId: s.runtime,
      runtimeLabel: this.config.displayName,
      model: { providerId: this.providerId, modelId: s.model },
      state: s.state === 'ready' ? 'active' : 'unknown',
      cwd: s.cwd,
      ...(s.effort ? { reasoningEffort: s.effort } : {}),
      ...(s.title ? { title: s.title.slice(0, 1000) } : {}),
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }
  }

  async listModels(): Promise<CordisXPlatformResult<readonly CordisXModelDescriptor[]>> {
    try {
      const catalog = await this.owner.discover()
      return {
        ok: true,
        value: catalog.models.map(m => ({
          contract: 'cordisx.platform-model/v1' as const,
          schemaVersion: 1 as const,
          ref: { providerId: this.providerId, modelId: m.id },
          hostId: this.providerId,
          label: m.label,
          isDefault: m.isDefault,
          features: [
            'text',
            'turn-input-files/v1',
            'turn-input-images-attempt/v1',
            'configure-idle-model/v1',
            'interrupt-only/v1',
            ...(m.efforts.length > 0
              ? ['creation-settings/v1', ...m.efforts.map(e => `reasoning-effort/${e}`)]
              : []),
          ],
        })),
      }
    } catch {
      return fail('adapter-unavailable', `${this.config.displayName} did not return a usable model catalog`)
    }
  }

  async listSessions(input: Parameters<ProviderConnection['listSessions']>[0]) {
    await this.owner.ensureLoaded()
    const rows = [...this.owner.sessions.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(s => this.summary(s))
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
    await this.owner.ensureLoaded()
    const s = ref.providerId === this.providerId ? this.owner.record(ref.remoteSessionId) : undefined
    if (!s) return fail('task-not-found', 'This runtime does not own the session')
    const turns: CordisXTurnProjection[] = s.turns.map(t => ({
      id: t.id,
      state: t.state,
      items: [
        ...(t.inputText ? [{ id: `${t.id}-user`, kind: 'user-message' as const, text: t.inputText }] : []),
        ...(t.outputText ? [{ id: `${t.id}-assistant`, kind: 'assistant-message' as const, text: t.outputText }] : []),
      ],
    }))
    return { ok: true, value: { ...this.summary(s), turns } }
  }

  private readonly pendingInstructions = new Map<string, string>()

  async createSession(input: Parameters<ProviderConnection['createSession']>[0], before?: () => boolean) {
    if (
      input.model.providerId !== this.providerId
      || !path.isAbsolute(input.cwd)
      || (input.settings
        && (input.settings.schemaVersion !== 1
          || !input.settings.reasoningEffort
          || input.settings.disableMcp
          || input.settings.disableTools
          || input.settings.reviewMcp))
      || input.effort
    ) {
      return unavailable()
    }
    const catalog = await this.listModels()
    if (!catalog.ok) return catalog
    const model = catalog.value.find(m => m.ref.modelId === input.model.modelId)
    if (!model) return fail('invalid-model', 'The runtime no longer advertises the model')
    const effort = input.settings?.reasoningEffort
    if (
      effort && (!NATIVE_CLI_ALLOWED_EFFORTS.has(effort) || !model.features?.includes(`reasoning-effort/${effort}`))
    ) {
      return fail('invalid-request', 'The selected model does not offer that thought level')
    }
    const prepared = await this.owner.prepareSession({
      operationId: randomUUID(),
      modelId: input.model.modelId,
      ...(effort ? { effort } : {}),
      cwd: input.cwd,
      allowed: async () => this.current(before),
    })
    const s = prepared.state === 'prepared' ? this.owner.record(prepared.sessionId) : undefined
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
    const current = await this.readSession(input.session)
    if (!current.ok) return current
    if (
      (input.effort && !NATIVE_CLI_ALLOWED_EFFORTS.has(input.effort))
      || current.value.model.modelId !== input.expectedModelId
      || current.value.state !== 'active'
      || !this.current(before)
    ) {
      return fail('invalid-request', 'The runtime cannot apply the requested settings')
    }
    const ok = await this.owner.configureSessionModel(input.session.remoteSessionId, input.modelId, input.effort)
    const s = this.owner.record(input.session.remoteSessionId)
    return ok && s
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
    const current = await this.readSession(input.session)
    if (!current.ok) return current
    if (input.action !== 'continue') return unavailable()
    const s = this.owner.record(input.session.remoteSessionId)
    return s
      ? { ok: true, value: { action: 'continue', session: this.summary(s) } }
      : fail('adapter-failure', 'The runtime could not restore the session')
  }

  async submitTurn(input: Parameters<ProviderConnection['submitTurn']>[0], before?: () => boolean) {
    if (input.operationId || input.operationDigest) return unavailable()
    const current = await this.readSession(input.session)
    if (!current.ok) return current
    if (
      current.value.state !== 'active'
      || current.value.turns.some(t => t.state === 'in-progress' || t.state === 'unknown')
    ) {
      return fail('invalid-request', 'The runtime session is busy or requires reconciliation')
    }
    if (input.files && input.stagedAttachments?.length) {
      return fail('invalid-request', 'Cannot combine legacy files with staged attachments')
    }
    if (input.files && current.value.model.modelId !== input.files.expectedModelId) {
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
    const started = await this.owner.startTurn({
      operationId,
      sessionId: input.session.remoteSessionId,
      prompt: instructions ? `${instructions}\n\n${basePrompt}` : basePrompt,
      recordInput: staged?.ok ? staged.recordInput : prepared?.recordInput ?? input.message,
      ...(prepared?.images.length ? { images: prepared.images } : {}),
      beforeDispatch: () => this.current(before),
    })
    if (!started.ok) return fail('adapter-failure', started.message)
    return {
      ok: true as const,
      value: {
        session: input.session,
        turnId: started.turnId,
        inputReceipt: {
          contract: 'cordisx.platform-input-receipt/v1' as const,
          schemaVersion: 1 as const,
          inputId: operationId,
          session: input.session,
          turnId: started.turnId,
          action: 'submit' as const,
          status: 'accepted' as const,
          expectedItemId: `${started.turnId}-user`,
        },
      },
    }
  }

  async controlTurn(
    input: Parameters<ProviderConnection['controlTurn']>[0],
    before?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>> {
    if (
      input.action !== 'interrupt'
      || !input.turnId
      || input.session.providerId !== this.providerId
      || !this.current(before)
    ) {
      return unavailable()
    }
    const turnId = input.turnId
    const ok = await this.owner.interruptTurn(input.session.remoteSessionId, turnId)
    return ok
      ? { ok: true, value: { action: 'interrupt', session: input.session, turnId } }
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
    await this.releaseOwner()
  }
}
