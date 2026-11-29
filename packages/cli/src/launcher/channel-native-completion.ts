import { codexTurn } from './agent-bridge-codex-history.js'
import { readChannelCompletion } from './channel-legacy-completion.js'
import { channelNativeFailureCode } from './channel-native-failure.js'
import { isChannelExternalSession } from './channel-external-records.js'
import type { ChannelNativeSessionsInput } from './channel-native-sessions-input.js'
import type { ChannelNativeSourceContext } from './channel-native-start-continuation.js'
import type { ChannelAcpSessions } from './channel-acp-sessions.js'

/** Read the exact owned turn and release its transient Channel source on completion. */
export async function channelNativeCompletion(
  input: ChannelNativeSessionsInput,
  external: ChannelAcpSessions | undefined,
  sources: Map<string, ChannelNativeSourceContext>,
  sessionId: string,
  turnId: string,
  includeFinal: boolean,
  reaction: boolean,
): Promise<
  { state: 'running' | 'completed' | 'failed' | 'uncertain'; text?: string; code?: string; silentReaction?: boolean }
> {
  if (isChannelExternalSession(sessionId)) {
    const result = external?.completion(sessionId, turnId, includeFinal)
      ?? { state: 'uncertain' as const, code: 'NATIVE_EFFECT_UNCERTAIN' }
    if (result.state !== 'running') {
      for (const [id, entry] of sources) if (entry.threadId === sessionId && entry.turnId === turnId) sources.delete(id)
    }
    return result
  }
  const turn = await codexTurn(input, sessionId, turnId)
  if (!turn || ['inProgress', 'running'].includes(String(turn.status))) return { state: 'running' }
  for (const [id, entry] of sources) if (entry.threadId === sessionId && entry.turnId === turnId) sources.delete(id)
  if (turn.status !== 'completed') return { state: 'failed', code: channelNativeFailureCode(turn) }
  if (!includeFinal) return { state: 'completed' }
  return readChannelCompletion(input.nativeRequest, sessionId, turnId, reaction)
}
