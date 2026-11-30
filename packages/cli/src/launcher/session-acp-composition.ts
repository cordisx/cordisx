import path from 'node:path'
import { loadHomeConfig } from '../config/home-config.js'
import { channelMemoryRuntimeConnection } from './channel-user-memory-connection.js'
import { SessionAcpOperations } from './session-acp-operations.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import type { CodexChatConfiguration } from './codex-chat-configuration.js'
import type { ChannelNativeSessions } from './channel-native-sessions.js'

/** Share the existing managed-provider authority while keeping agent sessions separately owned. */
export function sessionAcpComposition(input: {
  home?: { homeDir: string; profileId: string } | undefined
  environment?: Readonly<Record<string, string | undefined>> | undefined
  active: () => boolean
  managed: (id: string) => boolean
  prepare: Parameters<typeof channelMemoryRuntimeConnection>[0]['prepare']
  execution: () => ChatExecutionPreferences | undefined
  configuration: () => CodexChatConfiguration | undefined
  channel: () => ChannelNativeSessions | undefined
  agentCall: (operation: string, input: unknown, metadata?: unknown) => Promise<unknown>
}) {
  const memoryConnect = channelMemoryRuntimeConnection({
    active: input.active,
    managed: input.managed,
    prepare: input.prepare,
    config: () => loadHomeConfig(path.join(input.home!.homeDir, 'config.json')),
    environment: input.environment ?? process.env,
  })
  let pending: Promise<SessionAcpOperations> | undefined
  return {
    memoryConnect,
    available: () =>
      !!input.home && !!input.execution() && !!input.configuration() && !!input.channel() && input.active(),
    async sessions() {
      const home = input.home, execution = input.execution(), configuration = input.configuration()
      if (!home || !execution || !configuration || !input.channel() || !input.active()) return undefined
      if (!pending) {
        const created = SessionAcpOperations.open({
          home: home.homeDir,
          profile: home.profileId,
          configuration,
          execution,
          catalog: runtime => input.channel()!.modelOperation('list', { runtime }),
          sourceSelection: sessionId => input.channel()!.taskSelection(sessionId),
          agentCall: input.agentCall,
          external: {
            config: () => loadHomeConfig(path.join(home.homeDir, 'config.json')),
            env: { ...process.env, ...input.environment, CORDISX_HOME: home.homeDir },
            managed: input.managed,
            connect: memoryConnect,
          },
        }).catch(error => {
          if (pending === created) pending = undefined
          throw error
        })
        pending = created
      }
      return await pending
    },
    async close() {
      await (await pending?.catch(() => undefined))?.close()
    },
  }
}
