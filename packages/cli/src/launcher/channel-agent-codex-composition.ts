import path from 'node:path'
import { ChannelAgentCodexSessions } from './channel-agent-codex-sessions.js'
import { ChannelAgentCodexStore } from './channel-agent-codex-store.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import type { CodexChatConfiguration } from './codex-chat-configuration.js'
import type { SessionNativeOperations } from './session-native-operations.js'
import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'

/** Lazily open the profile-owned Channel session store for the current Host launch. */
export function channelAgentCodexComposition(input: {
  home: { homeDir: string; profileId: string } | undefined
  configuration(): CodexChatConfiguration | undefined
  execution(): ChatExecutionPreferences | undefined
  suite: SessionNativeOperations
  catalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>
}) {
  let pending: Promise<ChannelAgentCodexSessions> | undefined
  return async () => {
    const home = input.home, configuration = input.configuration(), execution = input.execution()
    if (!home || !configuration || !execution) return undefined
    if (!pending) {
      const created = ChannelAgentCodexStore.open(
        path.join(home.homeDir, 'apps', 'codex', 'profiles', home.profileId, 'agent-codex'),
      ).then(store =>
        new ChannelAgentCodexSessions({
          store,
          suite: input.suite,
          configuration,
          execution,
          catalog: input.catalog,
        })
      ).catch(error => {
        if (pending === created) pending = undefined
        throw error
      })
      pending = created
    }
    return await pending
  }
}
