export function isNativeSessionEvent(method: string): boolean
export function projectNativeSessionEvent(method: string, value: unknown, threadId: string): {
  type: string
  method: string
  params: Record<string, unknown>
}
export function projectNativeSessionRequest(method: string, value: unknown): Record<string, unknown>
