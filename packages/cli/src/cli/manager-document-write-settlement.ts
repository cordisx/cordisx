// Local owner-side receipts. RPC payloads and replies parsed from JSON never carry this identity.
const settled = new WeakSet<object>()

export function settledDocumentReplacement<T extends object>(reply: T): T {
  settled.add(reply)
  return reply
}

export function isSettledDocumentReplacement(reply: unknown): boolean {
  return reply !== null && typeof reply === 'object' && settled.has(reply)
}
