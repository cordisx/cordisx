import type { IncomingMessage } from 'node:http'

export type ClaudeModelRecipient =
  | { readonly kind: 'platform-session'; readonly model: string }
  | { readonly kind: 'reviewed-history'; readonly model: string; readonly current: () => Promise<boolean> }

/** Restrict Platform requests to the selected model and recheck any history-transfer authority. */
export async function reviewedClaudeModelRequest(
  request: IncomingMessage,
  pathname: string,
  recipient: ClaudeModelRecipient,
): Promise<Buffer | undefined> {
  if (
    request.method !== 'POST' || !/^\/(?:v1\/)?messages(?:\/count_tokens)?$/u.test(pathname)
    || request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity'
    || request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
  ) return undefined
  const parts: Buffer[] = []
  let bytes = 0
  for await (const part of request) {
    const buffer = Buffer.from(part)
    bytes += buffer.length
    if (bytes > 16 * 1024 * 1024) return undefined
    parts.push(buffer)
  }
  const body: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
  if (
    !body || typeof body !== 'object' || Array.isArray(body)
    || (body as Record<string, unknown>).model !== recipient.model
    || recipient.kind === 'reviewed-history' && !await recipient.current()
  ) return undefined
  // Forward the checked value, so a second parser cannot select a different duplicate field.
  return Buffer.from(JSON.stringify(body))
}
