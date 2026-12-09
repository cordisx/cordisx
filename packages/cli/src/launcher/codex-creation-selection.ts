import type { CodexCreationSettings } from '../codex-creation-settings.js'
import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'
import { loadHomeConfig } from '../config/home-config.js'
import path from 'node:path'

/** Changing provider without naming a model uses that provider's default, never another provider's model. */
export function codexCreationSelection(
  defaults: CodexCreationSettings,
  explicit: CodexCreationSettings,
  catalog: readonly NativeModelProviderCatalogEntry[],
): CodexCreationSettings {
  let providerId = explicit.providerId ?? defaults.providerId
  let model = explicit.model ?? (explicit.providerId !== undefined && explicit.providerId !== defaults.providerId
    ? undefined
    : defaults.model)
  const fast = explicit.fast ?? defaults.fast
  if (providerId === undefined && model !== undefined) {
    const providers = catalog.filter(row => row.models.some(entry => entry.id === model))
    if (providers.length !== 1) throw new Error('AMBIGUOUS_MODEL_PROVIDER')
    providerId = providers[0]!.providerId
  }
  if (providerId === undefined && fast === true && model === undefined) providerId = 'openai'
  if (providerId !== undefined) {
    const provider = catalog.find(row => row.providerId === providerId)
    if (!provider) throw new Error('PROVIDER_NOT_IN_CATALOG')
    model ??= provider.defaultModelId
    if (!model || !provider.models.some(row => row.id === model)) throw new Error('MODEL_NOT_IN_PROVIDER_CATALOG')
  }
  if (
    fast === true && providerId && model
    && !catalog.find(row => row.providerId === providerId)?.models.some(row => row.id === model && row.supportsFastMode)
  ) {
    throw new Error('FAST_NOT_SUPPORTED')
  }
  return { ...(providerId ? { providerId } : {}), ...(model ? { model } : {}), ...(fast === undefined ? {} : { fast }) }
}

/** Persisted model defaults pin future drafts; concrete launch flags remain explicit. */
export function codexDraftDefaults(
  defaults: CodexCreationSettings,
  explicit: CodexCreationSettings,
  catalog: readonly NativeModelProviderCatalogEntry[],
  effort?: string,
) {
  return {
    ...codexCreationSelection(defaults, explicit, catalog),
    pinned: defaults.providerId !== undefined || defaults.model !== undefined,
    ...(effort === undefined || effort === 'inherit' ? {} : { reasoningEffort: effort }),
  }
}

export async function readCodexDraftDefaults(
  preferences: import('./chat-execution-preferences.js').ChatExecutionPreferences | undefined,
  explicit: CodexCreationSettings,
  catalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>,
  clientScope?: Readonly<{ homeDir: string; profileId: string }>,
) {
  // The split desktop is a read-only consumer, not a second execution-store writer.
  const profile = preferences === undefined && clientScope !== undefined
    ? (await loadHomeConfig(path.join(clientScope.homeDir, 'config.json'))).apps.codex?.profiles[clientScope.profileId]
    : undefined
  const defaults = (await preferences?.creationDefaults())?.settings ?? profile?.chatCreation?.settings ?? {}
  if (!Object.keys(defaults).length) return explicit
  const effort = (await preferences?.defaults())?.settings.effort ?? profile?.chatExecution?.settings.effort
  return codexDraftDefaults(defaults, explicit, await catalog(), effort)
}
