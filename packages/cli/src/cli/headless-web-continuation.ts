import { createHash, createHmac, randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { loadHomeConfig } from '../config/home-config.js'
import type { ChatExecutionPreferences } from '../launcher/chat-execution-preferences.js'
import { continuationConfiguration } from '../launcher/channel-continuation-config.js'
import type { CordisXExactProviderAdapter } from '../renderer/platform/platform-service.js'
import { isChannelExternalSession } from '../launcher/channel-external-records.js'
import { ChannelConversationStore } from '../launcher/channel-conversation-store.js'
import type { ServiceContinuationSourceOwner } from './service-continuation-source-owner.js'
import { prepareSharedTerminalService } from './terminal-shared-service.js'
import type { CordisXPlatformContinuationModelRefV1 } from '../platform-continuation.js'
import { observedAcpSourceRoute } from '../launcher/platform-acp-source-fence.js'
import { platformContinuationSessionKey } from '../launcher/platform-continuation-store.js'
import { ServiceWebContinuationAuthority } from './service-web-continuation-authority.js'

export interface HeadlessContinuationSource {
  readonly preferences: ChatExecutionPreferences | undefined
  readonly backend: string | undefined
  readonly workMode: (id: string) => 'default' | 'plan' | undefined
  /** In-memory evidence captured from the actual Codex backend launch, never a plugin input. */
  readonly codexRoute?: (
    id: string,
  ) => { readonly provider: unknown; readonly credentials: Record<string, string> } | undefined
}

/** Bind Web-created or exactly read native sources to the current backend; Channel ownership is checked separately. */
export function headlessWebContinuation(input: {
  readonly owner: ServiceContinuationSourceOwner
  readonly stateDirectory: string
  readonly configPath: string
  readonly env: NodeJS.ProcessEnv
  readonly source: () => HeadlessContinuationSource
  readonly channel?: () => ChannelConversationStore | undefined
}) {
  const sources = new Map<string, { providerId: string; backend: string }>()
  const routeKey = randomBytes(32)
  const acpSources = new Map<string, string>()
  const routeRevision = async (
    target: CordisXPlatformContinuationModelRefV1,
    actual?: { serviceId: string; baseUrl: string; key: string },
    source = false,
  ) => {
    if (!target.providerId.startsWith('acp-claude-code-')) {
      // The current Codex backend projects these declarations before it starts. Bind the
      // reviewed destination to the same service, credential and backend generation.
      if (actual || source || !input.source().backend) return undefined
      try {
        const backend = input.source().backend
        const config = await loadHomeConfig(input.configPath)
        const declared = config.providers.find(p => p.id === target.providerId && p.kind === 'model-service')
        if (!declared || declared.kind !== 'model-service') return undefined
        const service = prepareSharedTerminalService(config, 'codex', target.providerId, target.modelId, input.env)
        const names = [declared.apiKeyEnv, ...Object.values(declared.runtimeOptions?.codex?.env_http_headers ?? {})]
        const credentials = Object.fromEntries(names.map(name => [name, service?.environment[name] ?? '']))
        const actualRoute = input.source().codexRoute?.(target.providerId)
        if (
          !service?.provider || names.some(name => !credentials[name]) || !actualRoute || !backend
          || !isDeepStrictEqual(actualRoute, { provider: service.provider, credentials })
          || input.source().backend !== backend
        ) return undefined
        return createHmac('sha256', routeKey).update(JSON.stringify([
          'codex',
          backend,
          target.providerId,
          target.modelId,
          actualRoute,
        ])).digest('hex')
      } catch {
        return undefined
      }
    }
    const serviceId = target.providerId.slice('acp-claude-code-'.length)
    try {
      if (actual && actual.serviceId !== serviceId) return undefined
      const config = actual ? undefined : await loadHomeConfig(input.configPath)
      const service = config
        && prepareSharedTerminalService(config, 'claude-code', serviceId, target.modelId, input.env, 'acp')
      const base = actual?.baseUrl ?? service?.environment.ANTHROPIC_BASE_URL,
        key = actual?.key ?? service?.environment.ANTHROPIC_AUTH_TOKEN
      if (!base || !key) return undefined
      if (source) return observedAcpSourceRoute(serviceId, target.modelId, base, key)
      return createHmac('sha256', routeKey).update(JSON.stringify([serviceId, base, key, target.modelId])).digest('hex')
    } catch {
      return undefined
    }
  }
  const authority = new ServiceWebContinuationAuthority(input.owner, {
    inspectAcpWebSource: async (ref, model) => {
      const known = acpSources.get(platformContinuationSessionKey(ref)), backend = input.source().backend
      if (!known || !backend || known !== backend) return undefined
      const current = await routeRevision({ providerId: ref.providerId, modelId: model }, undefined, true)
      return input.source().backend === backend ? current : undefined
    },
    isChannelSession: async ref => {
      const store = input.channel?.()
      if (!store) {
        if (input.channel) return true
        try {
          await stat(path.join(input.stateDirectory, '..', 'channel-conversations.json'))
          return true // A dormant Channel ledger has no live owner to attest its bindings.
        } catch (error) {
          return (error as NodeJS.ErrnoException).code !== 'ENOENT'
        }
      }
      const state = store.snapshot(), id = ref.remoteSessionId
      return !!state.externalSessions?.[id] || Object.values(state.bindings).some(binding => binding.sessionId === id)
        || Object.values(state.jobs).some(job => job.sessionId === id)
        || id in state.taskSettings || id in state.continuations || id in state.liveTakeovers
        || ChannelConversationStore.logicalSessionFenced(state, id)
    },
    inspectCodexSourceConfiguration: async (id, thread) => {
      const { preferences, backend, workMode } = input.source(), own = sources.get(id)
      if (!preferences || !backend || !own || own.providerId !== thread.modelProvider || own.backend !== backend) {
        return undefined
      }
      await preferences.settled()
      if (!preferences.observationConfirmed(id) || preferences.hasUncertainNativeEffect('local', id)) return undefined
      const record = preferences.read('local', id)
      if (
        !record || record.application !== 'applied' || record.revision !== record.appliedRevision
        || record.pendingCreation || record.code
      ) return undefined
      const cfg = continuationConfiguration(record.effective, undefined, workMode(id))
      if (
        !cfg || cfg.model !== thread.model || cfg.providerId !== thread.modelProvider || cfg.cwd !== thread.cwd
        || cfg.permissionProfile !== null || cfg.execution.workMode !== 'default' || cfg.serviceTier === 'priority'
        || cfg.sandbox.type !== 'readOnly' || cfg.sandbox.networkAccess === true || cfg.approvalsReviewer !== 'user'
      ) return undefined
      return {
        compatibleWithAgy: false,
        compatibleWithClaudeHistoryOnly: true,
        codexConfiguration: cfg,
        configFingerprint: createHash('sha256').update(JSON.stringify([backend, record.revision, cfg])).digest('hex'),
      }
    },
  }, routeRevision)
  return {
    authority,
    trackWebCreations(
      adapter: CordisXExactProviderAdapter,
      backendGeneration: () => string | undefined,
    ): CordisXExactProviderAdapter['createTask'] {
      return async (value, fence) => {
        const generation = backendGeneration()
        const result = await adapter.createTask(value, fence)
        if (
          result.ok && fence?.source === 'web' && fence.isCurrent() && generation && generation === backendGeneration()
          && result.value.ref.providerId === value.model.providerId
        ) {
          if (!isChannelExternalSession(result.value.ref.remoteSessionId)) {
            if (sources.size >= 4096) sources.delete(sources.keys().next().value!)
            sources.set(result.value.ref.remoteSessionId, { providerId: value.model.providerId, backend: generation })
          } else if (result.value.runtimeId === 'claude-code' && result.value.model.modelId === value.model.modelId) {
            const route = await routeRevision(value.model, undefined, true)
            if (route && fence.isCurrent() && generation === backendGeneration()) {
              if (acpSources.size >= 4096) acpSources.delete(acpSources.keys().next().value!)
              acpSources.set(platformContinuationSessionKey(result.value.ref), generation)
            }
          }
        }
        return result
      }
    },
    trackWebReads(
      adapter: CordisXExactProviderAdapter,
      backendGeneration: () => string | undefined,
    ): CordisXExactProviderAdapter['readTask'] {
      return async value => {
        const generation = backendGeneration()
        const result = await adapter.readTask(value)
        if (
          result.ok && generation && generation === backendGeneration()
          && !isChannelExternalSession(value.session.remoteSessionId)
          && result.value.ref.providerId === value.session.providerId
          && result.value.ref.remoteSessionId === value.session.remoteSessionId
          && result.value.model.providerId === value.session.providerId
        ) {
          try {
            if (!await authority.isChannelSession(value.session) && generation === backendGeneration()) {
              if (sources.size >= 4096) sources.delete(sources.keys().next().value!)
              sources.set(value.session.remoteSessionId, { providerId: value.session.providerId, backend: generation })
            }
          } catch {
            // Read succeeds normally; continuation remains unavailable without owner proof.
          }
        }
        return result
      }
    },
  }
}
