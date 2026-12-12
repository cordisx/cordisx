import type { ChannelConversationAccess } from './channel-conversation-access.js'
import { object } from './channel-conversation-tool-values.js'

const SAFE_ID_RE = /^[^\p{Cc}\p{Cf}\r\n]{1,256}$/u
const ALLOWED_KEYS = new Set(['adapterId', 'userId', 'accountId', 'tenantId'])

function safeOptionalId(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || !SAFE_ID_RE.test(trimmed)) return null
  return trimmed
}

/**
 * Local-only Management RPC handler for Channel sender avatars.
 * Never callable by agent tools (`metadata !== undefined` is rejected) and never exposes raw provider CDN URLs.
 */
export async function channelSenderAvatarLocal(
  access: ChannelConversationAccess | undefined,
  value: unknown,
  metadata: unknown,
): Promise<
  { readonly status: 'ok'; readonly dataUrl?: string } | {
    readonly status: 'rejected' | 'unavailable'
    readonly code: string
  }
> {
  if (metadata !== undefined) return { status: 'rejected', code: 'LOCAL_USER_REQUIRED' }
  if (!access?.senderAvatar) return { status: 'unavailable', code: 'CHANNEL_UNAVAILABLE' }
  let input: Record<string, unknown>
  try {
    input = object(value)
  } catch {
    return { status: 'rejected', code: 'CHANNEL_AVATAR_INVALID_REQUEST' }
  }
  if (Object.keys(input).some(key => !ALLOWED_KEYS.has(key))) {
    return { status: 'rejected', code: 'CHANNEL_AVATAR_INVALID_REQUEST' }
  }
  const adapterId = safeOptionalId(input.adapterId)
  const userId = safeOptionalId(input.userId)
  const accountId = safeOptionalId(input.accountId)
  const tenantId = safeOptionalId(input.tenantId)
  if (!adapterId || !userId || accountId === null || tenantId === null) {
    return { status: 'rejected', code: 'CHANNEL_AVATAR_INVALID_REQUEST' }
  }
  const lowerAdapter = adapterId.toLowerCase()
  if (lowerAdapter !== 'feishu' && lowerAdapter !== 'lark') {
    return { status: 'ok' }
  }
  try {
    const avatar = await access.senderAvatar({
      adapterId: lowerAdapter,
      userId,
      ...(accountId ? { accountId } : {}),
      ...(tenantId ? { tenantId } : {}),
    })
    if (!avatar || avatar.encoding !== 'base64' || avatar.mediaType !== 'image/png' || !avatar.data) {
      return { status: 'ok' }
    }
    return { status: 'ok', dataUrl: `data:${avatar.mediaType};base64,${avatar.data}` }
  } catch {
    return { status: 'ok' }
  }
}
