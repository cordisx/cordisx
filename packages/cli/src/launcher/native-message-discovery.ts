import { callerThreadId, callerTurnId } from './agent-bridge-context.js'
import { attachedMessageCurrent, type NativeMessageScope } from './attached-codex-messages.js'
import type { NativeAgentModelsAuthority } from './native-agent-models.js'
import type { NativeSubmissionControlServer } from './native-submission-control-contracts.js'

export type NativeDeliveryRoute = 'ordinary' | 'exact-native-decision' | 'busy' | 'unavailable'
type BindingCheck = Parameters<NativeSubmissionControlServer['bindDelegatedScope']>[0]
type FromNative = { thread?: { id?: string; modelProvider?: string; model?: string; status?: { type?: string } } }

/** Return routing facts only. The later send performs all admission checks on its own invocation. */
export async function inspectNativeMessageRoute(
  scope: NativeMessageScope,
  ports: {
    read: (target: string) => Promise<unknown>
    ordinary: (target: string, provider: string) => Promise<boolean | 'provider-unavailable'> | undefined
    route: (target: string, provider: string) => Promise<boolean>
    binding: (input: Parameters<BindingCheck>[0]) => ReturnType<BindingCheck> | undefined
  },
): Promise<NativeDeliveryRoute> {
  const observe = async () => (await ports.read(scope.target) as FromNative | null)?.thread
  const thread = await observe()
  if (thread?.id !== scope.target || !thread.modelProvider) return 'unavailable'
  const status = thread.status?.type
  if (status === 'active') return 'busy'
  if (status !== 'idle' && status !== 'notLoaded') return 'unavailable'
  const allowed = await ports.ordinary(scope.target, thread.modelProvider)
  if (allowed !== true && allowed !== false) return 'unavailable'
  if (!allowed && status === 'idle') {
    if (!await ports.route(scope.target, thread.modelProvider)) return 'unavailable'
    const stamp = await ports.binding({
      threadId: scope.target,
      providerId: thread.modelProvider,
      source: scope.source,
      turn: scope.turn,
      ...(thread.model ? { model: thread.model } : {}),
    })
    if (!stamp) return 'unavailable'
  }
  const latest = await observe()
  if (
    latest?.id !== thread.id || latest.modelProvider !== thread.modelProvider || latest.model !== thread.model
    || latest.status?.type !== status
  ) return 'unavailable'
  return 'ordinary'
}

export async function discoverNativeMessageSend(
  authority: Pick<
    NativeAgentModelsAuthority,
    'attachedCodexMessages' | 'sessionTools' | 'inspectMessageRoute' | 'sessionTurnGuard'
  >,
  target: string | undefined,
  metadata: unknown,
  beforeEffect: (() => Promise<boolean>) | undefined,
) {
  const { attachedCodexMessages, inspectMessageRoute } = authority
  const enabled = !!(attachedCodexMessages && authority.sessionTools && inspectMessageRoute)
  const base = {
    version: 1,
    scope: 'service-attached-codex',
    mode: 'start',
    registeredTools: enabled ? ['session_send', 'send_message'] : [],
    decisionBinding: 'same-owner-native-mcp-invocation',
    externalDecisionReceipt: 'unsupported',
    conversationTextReceipt: 'unsupported',
    toolVisibility: 'intersect-with-caller-tools',
    uncertainOutcome: 'read-target-history-before-any-new-operation',
    operationIdentity: 'retain-original-tool-and-operation-id',
    automaticFallback: false,
  }
  if (target === undefined) return base
  const unavailable = { ...base, target: { sessionId: target, state: 'unavailable', preferredTool: null } }
  if (!enabled) return unavailable
  const source = callerThreadId(metadata), turn = callerTurnId(metadata)
  if (!source || !turn || !beforeEffect) return unavailable
  const owned = attachedMessageCurrent(attachedCodexMessages, target, metadata, beforeEffect)
  const current = async () =>
    await owned() && await authority.sessionTurnGuard?.({ sessionId: target }, metadata) === undefined
  try {
    if (!await current()) return unavailable
    const state = await inspectMessageRoute({ source, turn, target })
    if (!await current()) return unavailable
    return {
      ...base,
      target: {
        sessionId: target,
        state,
        preferredTool: state === 'ordinary' ? 'session_send' : null,
        ...(state === 'ordinary' ? { plainTextTool: 'send_message' } : {}),
        ...(state === 'exact-native-decision'
          ? { conditionalTool: 'session_send', conditionalPlainTextTool: 'send_message' }
          : {}),
      },
    }
  } catch {
    return unavailable
  }
}
