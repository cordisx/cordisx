import { loadHomeConfig } from '../config/home-config.js'
import { mergeHomeEnvironment } from '../config/home-config-environment.js'
import { readModelServices, saveModelServices } from '../launcher/model-service-store.js'
import type { NativeModelProviderCatalogEntry } from '../launcher/native-model-provider-catalog.js'
import { managedProviderDisplay } from '../managed-provider-display.js'
import type { PluginManagementService } from '../management/service.js'
import type { ModelServicesSaveRequest } from '../model-service-contracts.js'
import {
  controlPlaneError,
  type ControlPlanePluginsListResultV1,
  type ControlPlanePluginToggleRequestV1,
  type ControlPlanePluginToggleResultV1,
  type ControlPlanePluginViewV1,
  type ControlPlaneProvidersListResultV1,
  type ControlPlaneProvidersSaveRequestV1,
  type ControlPlaneProvidersSaveResultV1,
  type ControlPlaneProvidersVerifyRequestV1,
  type ControlPlaneProvidersVerifyResultV1,
  type ControlPlaneProviderValidationIssueV1,
  type ControlPlaneProviderVerificationItemV1,
  type ControlPlaneResultV1,
} from './contracts.js'
import type { ControlPlaneOperationLedger } from './operation-ledger.js'

export interface ControlPlaneResourcesOptions {
  readonly configPath: string
  readonly environment: NodeJS.ProcessEnv
  readonly selfModelApiPorts?: () => readonly number[]
  readonly managedCatalog?: () => Promise<readonly NativeModelProviderCatalogEntry[]>
  readonly pluginManagement?: () => PluginManagementService | undefined
  readonly ledger: ControlPlaneOperationLedger
}

async function probeProviderModelsEndpoint(
  baseUrl: string,
  apiKey: string,
  protocols: readonly string[],
): Promise<ControlPlaneProviderValidationIssueV1 | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5_000)
  timer.unref()
  try {
    const trimmed = baseUrl.replace(/\/+$/u, '')
    const anthropicOnly = protocols.length > 0 && protocols.every(p => p === 'anthropic-messages')
    const headers: Record<string, string> = anthropicOnly
      ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
      : { authorization: `Bearer ${apiKey}` }
    const response = await fetch(`${trimmed}/models`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    })
    if (response.status === 401 || response.status === 403) {
      return {
        code: 'upstream-rejected',
        httpStatus: response.status,
        message: `Upstream provider endpoint rejected credentials with HTTP ${response.status}`,
      }
    }
    if (response.status >= 500) {
      return {
        code: 'upstream-unreachable',
        httpStatus: response.status,
        message: `Upstream provider endpoint returned HTTP ${response.status}`,
      }
    }
    return undefined
  } catch (error) {
    return {
      code: 'upstream-unreachable',
      message: error instanceof Error ? error.message : 'Upstream provider endpoint could not be reached',
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function listControlPlaneProviders(
  options: ControlPlaneResourcesOptions,
): Promise<ControlPlaneResultV1<ControlPlaneProvidersListResultV1>> {
  const selfPorts = options.selfModelApiPorts?.()
  const read = await readModelServices(
    options.configPath,
    options.environment,
    selfPorts ? { selfModelApiPorts: selfPorts } : {},
  )
  if (read.status !== 'ok') {
    return controlPlaneError('provider-unavailable', 'Model service configuration could not be read')
  }
  const declaredIds = new Set(read.services.map(service => service.id))
  const managed = (await options.managedCatalog?.().catch(() => []) ?? [])
    .filter(entry => !declaredIds.has(entry.providerId))
    .map(entry => ({
      providerId: entry.providerId,
      pluginId: entry.pluginId,
      title: entry.title ?? managedProviderDisplay(entry.providerId)?.title ?? entry.providerId,
      models: entry.models.map(model => ({ id: model.id, label: model.label })),
    }))
  return {
    contract: 'cordisx.control-plane.providers/v1',
    schemaVersion: 1,
    ok: true,
    revision: read.revision,
    services: read.services.map(service => ({
      id: service.id,
      displayName: service.displayName,
      baseUrl: service.baseUrl,
      apiKeyEnv: service.apiKeyEnv,
      protocols: [...service.protocols],
      ...(service.runtimeProtocols ? { runtimeProtocols: { ...service.runtimeProtocols } } : {}),
      codexModels: [...service.codexModels],
      claudeModels: [...service.claudeModels],
      sharedModels: [...(service.sharedModels ?? [])],
      agyModels: [...(service.agyModels ?? [])],
      dshModels: [...(service.dshModels ?? [])],
      enabled: service.enabled,
      keyConfigured: service.keyConfigured,
      ...(service.httpHeaderNames ? { fixedHttpHeaderNames: [...service.httpHeaderNames] } : {}),
      ...(service.runtimeOptions?.codex?.env_http_headers
        ? { envHttpHeaders: { ...service.runtimeOptions.codex.env_http_headers } }
        : {}),
      ...(service.validationIssues ? { validationIssues: [...service.validationIssues] } : {}),
    })),
    managedProviders: managed,
  }
}

export async function saveControlPlaneProviders(
  options: ControlPlaneResourcesOptions,
  input: ControlPlaneProvidersSaveRequestV1,
): Promise<ControlPlaneResultV1<ControlPlaneProvidersSaveResultV1>> {
  if (
    !input || typeof input !== 'object' || typeof input.expectedRevision !== 'string' || !Array.isArray(input.services)
  ) {
    return controlPlaneError('invalid-request', 'providers.save requires expectedRevision and services array')
  }
  const { operationId, ...payload } = input
  return await options.ledger.run({
    operation: 'providers.save',
    operationId,
    requireOperationId: false,
    payload,
    execute: async markDispatched => {
      const selfPorts = options.selfModelApiPorts?.()
      const saved = await saveModelServices(
        options.configPath,
        payload as unknown as ModelServicesSaveRequest,
        {
          environment: options.environment,
          ...(selfPorts ? { selfModelApiPorts: selfPorts } : {}),
        },
      )
      if (saved.status !== 'applied') {
        if (saved.status === 'unknown') {
          return controlPlaneError(
            'reconciliation-required',
            'Model service save result is uncertain; inspect providers.list before retrying',
          )
        }
        if (saved.code === 'conflict') {
          return controlPlaneError(
            'revision-conflict',
            'Model service configuration revision changed; re-read providers.list before saving',
          )
        }
        return controlPlaneError(
          saved.code === 'invalid' ? 'invalid-request' : 'internal-error',
          saved.message ?? 'Model service save was rejected',
        )
      }
      markDispatched()
      return {
        contract: 'cordisx.control-plane.providers-save/v1',
        schemaVersion: 1,
        ok: true,
        ...(operationId ? { operationId } : {}),
        status: 'applied',
        applies: saved.applies,
        revision: saved.revision,
      }
    },
  })
}

export async function verifyControlPlaneProviders(
  options: ControlPlaneResourcesOptions,
  input: ControlPlaneProvidersVerifyRequestV1 = {},
): Promise<ControlPlaneResultV1<ControlPlaneProvidersVerifyResultV1>> {
  const selfPorts = options.selfModelApiPorts?.()
  const read = await readModelServices(
    options.configPath,
    options.environment,
    selfPorts ? { selfModelApiPorts: selfPorts } : {},
  )
  if (read.status !== 'ok') {
    return controlPlaneError('provider-unavailable', 'Model service configuration could not be read')
  }
  const selected = input.providerId
    ? read.services.filter(service => service.id === input.providerId)
    : read.services
  if (input.providerId && selected.length === 0) {
    return controlPlaneError(
      'provider-unavailable',
      `Declared model service provider "${input.providerId}" was not found`,
    )
  }
  const homeConfig = input.probeUpstream ? await loadHomeConfig(options.configPath).catch(() => undefined) : undefined
  const mergedEnv = homeConfig
    ? mergeHomeEnvironment(options.environment, homeConfig.environmentVariables)
    : options.environment

  const results: ControlPlaneProviderVerificationItemV1[] = await Promise.all(
    selected.map(async service => {
      const issues: ControlPlaneProviderValidationIssueV1[] = [...(service.validationIssues ?? [])]
      if (input.probeUpstream && service.enabled && issues.length === 0 && service.keyConfigured) {
        const key = mergedEnv[service.apiKeyEnv]?.trim()
        if (key) {
          const upstreamIssue = await probeProviderModelsEndpoint(service.baseUrl, key, service.protocols)
          if (upstreamIssue) issues.push(upstreamIssue)
        }
      }
      const ready = service.enabled && service.keyConfigured && issues.length === 0
      return {
        providerId: service.id,
        displayName: service.displayName,
        enabled: service.enabled,
        keyConfigured: service.keyConfigured,
        ready,
        issues,
      }
    }),
  )

  return {
    contract: 'cordisx.control-plane.providers-verify/v1',
    schemaVersion: 1,
    ok: true,
    allReady: results.every(item => !item.enabled || item.ready),
    results,
  }
}

function projectPluginStatus(status: string): ControlPlanePluginViewV1['status'] {
  switch (status) {
    case 'active':
    case 'disabled':
    case 'pending-activation':
    case 'unavailable-in-service-mode':
    case 'failed':
      return status
    case 'rollback-failed':
      return 'failed'
    default:
      return 'pending-activation'
  }
}

export async function listControlPlanePlugins(
  options: ControlPlaneResourcesOptions,
): Promise<ControlPlaneResultV1<ControlPlanePluginsListResultV1>> {
  const management = options.pluginManagement?.()
  if (!management) {
    return controlPlaneError('runtime-unavailable', 'Plugin management service is unavailable')
  }
  const snapshot = await management.query()
  return {
    contract: 'cordisx.control-plane.plugins/v1',
    schemaVersion: 1,
    ok: true,
    profileId: snapshot.profileId,
    revision: snapshot.revision,
    activationRevision: snapshot.activationRevision,
    runtime: snapshot.runtime,
    plugins: snapshot.plugins.map(plugin => ({
      id: plugin.id,
      name: plugin.name,
      version: plugin.version,
      digest: plugin.digest,
      enabled: plugin.enabled,
      status: projectPluginStatus(plugin.status),
      ...(plugin.canonicalSource ? { canonicalSource: plugin.canonicalSource } : {}),
      dependencies: [...plugin.dependencies],
      dependents: [...plugin.dependents],
    })),
  }
}

export async function toggleControlPlanePlugin(
  options: ControlPlaneResourcesOptions,
  action: 'enable' | 'disable',
  input: ControlPlanePluginToggleRequestV1,
): Promise<ControlPlaneResultV1<ControlPlanePluginToggleResultV1>> {
  if (!input || typeof input.pluginId !== 'string' || !input.pluginId.trim()) {
    return controlPlaneError('invalid-request', `plugins.${action} requires pluginId`)
  }
  const pluginId = input.pluginId.trim()
  return await options.ledger.run({
    operation: `plugins.${action}`,
    operationId: input.operationId,
    requireOperationId: false,
    payload: { action, pluginId },
    execute: async markDispatched => {
      const management = options.pluginManagement?.()
      if (!management) {
        return controlPlaneError('runtime-unavailable', 'Plugin management service is unavailable')
      }
      const initial = await management.query()
      if (!initial.plugins.some(plugin => plugin.id === pluginId)) {
        return controlPlaneError('plugin-not-found', `Installed plugin "${pluginId}" was not found`)
      }
      const planned = await management.plan({
        kind: action === 'enable' ? 'plugin-enable' : 'plugin-disable',
        pluginId,
      })
      if (planned.status === 'permission-review-required') {
        return controlPlaneError(
          'permission-review-required',
          `Plugin "${pluginId}" requires interactive permission review before ${action}`,
        )
      }
      if (planned.status === 'conflict') {
        return controlPlaneError('revision-conflict', planned.error.message)
      }
      if (planned.status === 'rejected') {
        return controlPlaneError('invalid-request', planned.error.message)
      }
      if (planned.status !== 'planned' || !planned.executionRequest) {
        return controlPlaneError('internal-error', `Plugin ${action} plan did not yield an executable request`)
      }
      markDispatched()
      const executed = await management.execute(planned.executionRequest, planned.snapshot.revision)
      if (executed.status === 'permission-review-required') {
        return controlPlaneError(
          'permission-review-required',
          `Plugin "${pluginId}" requires interactive permission review before ${action}`,
        )
      }
      if (executed.status === 'conflict') {
        return controlPlaneError('revision-conflict', executed.error.message)
      }
      if (executed.status === 'rejected') {
        return controlPlaneError('invalid-request', executed.error.message)
      }
      if (executed.status !== 'applied') {
        return controlPlaneError('internal-error', `Unexpected plugin ${action} status: ${executed.status}`)
      }
      return {
        contract: 'cordisx.control-plane.plugin-mutation/v1',
        schemaVersion: 1,
        ok: true,
        ...(input.operationId ? { operationId: input.operationId } : {}),
        status: 'applied',
        action,
        pluginId,
        pendingActivation: executed.pendingActivation === true,
        revision: executed.snapshot.revision,
        activationRevision: executed.snapshot.activationRevision,
      }
    },
  })
}
