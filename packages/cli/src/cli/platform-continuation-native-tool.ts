import type { CordisXPlatformContinuationSessionRefV1 } from '../platform-continuation.js'

/** Resolve a request against the currently owned native connection and active turn. */
export interface PlatformNativeHistoryAccess {
  readonly session: CordisXPlatformContinuationSessionRefV1
  readonly current: () => Promise<boolean>
  readonly read: (input: { readonly limit?: number; readonly cursor?: string }) => Promise<unknown>
}

type ToolResult = { success: boolean; contentItems: { type: 'inputText'; text: string }[] }
const unavailable = (): ToolResult => ({
  success: false,
  contentItems: [{ type: 'inputText', text: '{"status":"unavailable"}' }],
})

/** The source is derived from the confirmed relation, never from model-supplied arguments. */
export async function platformContinuationNativeTool(
  value: unknown,
  active: (threadId: string, turnId: string) => Promise<PlatformNativeHistoryAccess | undefined>,
): Promise<ToolResult | undefined> {
  const call = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
  if (!call || call.tool !== 'cordisx_continuation_history') return undefined
  if (
    call.namespace != null || typeof call.threadId !== 'string' || !call.threadId
    || typeof call.turnId !== 'string' || !call.turnId || typeof call.callId !== 'string' || !call.callId
    || !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)
  ) return unavailable()
  const args = call.arguments as Record<string, unknown>
  if (
    Object.keys(args).some(key => key !== 'limit' && key !== 'cursor')
    || args.limit !== undefined && (!Number.isSafeInteger(args.limit) || Number(args.limit) < 1)
    || args.cursor !== undefined && (typeof args.cursor !== 'string' || args.cursor.length > 48)
  ) {
    return unavailable()
  }
  try {
    const access = await active(call.threadId, call.turnId)
    if (!access || access.session.remoteSessionId !== call.threadId || !await access.current()) return unavailable()
    const page = await access.read({
      ...(args.limit === undefined ? {} : { limit: Math.min(Number(args.limit), 32) }),
      ...(args.cursor === undefined ? {} : { cursor: args.cursor as string }),
    })
    if (!await access.current()) return unavailable()
    const text = JSON.stringify(page)
    if (text.length > 128_000) return unavailable()
    return { success: true, contentItems: [{ type: 'inputText', text }] }
  } catch {
    return unavailable()
  }
}
