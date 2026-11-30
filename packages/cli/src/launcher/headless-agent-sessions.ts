import { loadHomeConfig } from '../config/home-config.js'
import { dispatchUnifiedSession } from './unified-session-dispatch.js'
import { SessionAcpOperations } from './session-acp-operations.js'
import { SessionOperationLedger } from './session-operation-ledger.js'
import type { ChannelConversationTools } from './channel-conversation-tools.js'
import type { ChannelNativeSessions } from './channel-native-sessions.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import type { CodexChatConfiguration } from './codex-chat-configuration.js'

/** Channel-scoped external sessions share the existing headless Host authorities. */
export function headlessAgentSessions(input: {
  readonly home: string
  readonly profile: string
  readonly configPath: string
  readonly environment: NodeJS.ProcessEnv
  readonly execution: ChatExecutionPreferences
  readonly configuration: CodexChatConfiguration
  native(): ChannelNativeSessions | undefined
  tools(): ChannelConversationTools | undefined
  closed(): boolean
}) {
  const ledger = new SessionOperationLedger()
  let pending: Promise<SessionAcpOperations> | undefined
  let closing = false
  const channel = async (operation: string, value: unknown, metadata?: unknown) =>
    await input.tools()?.call(operation, value, metadata) ?? { status: 'unavailable', code: 'CHANNEL_UNAVAILABLE' }
  const sessions = async () => {
    if (closing || input.closed() || !input.native() || !input.tools()) return undefined
    if (!pending) {
      const created = SessionAcpOperations.open({
        home: input.home,
        profile: input.profile,
        configuration: input.configuration,
        execution: input.execution,
        catalog: runtime => input.native()!.modelOperation('list', { runtime }),
        sourceSelection: session => input.native()!.taskSelection(session),
        agentCall: call,
        external: {
          config: () => loadHomeConfig(input.configPath),
          env: { ...input.environment, CORDISX_HOME: input.home },
        },
      }).catch(error => {
        if (pending === created) pending = undefined
        throw error
      })
      pending = created
    }
    return await pending
  }
  const call = async (operation: string, value: unknown, metadata?: unknown): Promise<unknown> => {
    if (closing || input.closed()) return { status: 'unavailable', reason: 'session-operations-unavailable' }
    if (operation.startsWith('channel:')) return channel(operation.slice('channel:'.length), value, metadata)
    if (!operation.startsWith('unified-session:')) {
      return { status: 'unavailable', reason: 'session-operation-unsupported' }
    }
    return await dispatchUnifiedSession(
      {
        externalSessionOnce: ledger,
        externalSessionTools: sessions,
        channel,
        sessionTurnGuard: async (args, meta) =>
          await input.tools()?.executionGuard('session-turn-control', args, meta)
            ?? { status: 'unavailable', reason: 'channel-guard-unavailable' },
      },
      operation.slice('unified-session:'.length),
      value,
      metadata,
      undefined,
      async () => ({ status: 'unavailable' }),
    )
  }
  return {
    call,
    async close() {
      closing = true
      await (await pending?.catch(() => undefined))?.close()
    },
  }
}
