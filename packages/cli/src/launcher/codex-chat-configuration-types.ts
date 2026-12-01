import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import type { CodexChatSettingsGuard } from './codex-chat-settings.js'
import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'
import type { NativeBridgeMethod } from './native-submission-control-server.js'
import type { ProjectSelection } from './codex-project-policy.js'

export interface Configuration {
  revision: number
  fast?: boolean
  reviewer?: 'user' | 'auto_review'
  project?: ProjectSelection
  application: 'saved' | 'submitted' | 'applied' | 'unknown'
  projectAssociation?: 'pending'
  /** Project membership only; this does not create a filesystem sandbox. */
  fullAccessProject?: true
}
export function visibleConfiguration(value: Configuration, operation: string) {
  if (operation.startsWith('reviewer')) return value
  const { reviewer: _reviewer, ...otherSettings } = value
  return otherSettings
}
export interface NativeToolInput {
  tool: string
  sourceThreadId: string
  sourceTurnId?: string | undefined
  arguments: Record<string, unknown>
}

export interface CodexConfigurationAuthority {
  preferences: ChatExecutionPreferences
  file: string
  catalog?(): Promise<readonly NativeModelProviderCatalogEntry[]>
  request(method: NativeBridgeMethod, params: Record<string, unknown>): Promise<unknown>
  tool?(input: NativeToolInput): Promise<unknown>
  guard?: CodexChatSettingsGuard | undefined
  headlessProjects?: import('./headless-project-catalog.js').HeadlessProjectCatalog | undefined
  sandboxAuxiliaryRoot?: string | undefined
}
