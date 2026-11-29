/** Attribute a Channel decision only after its exact native request was claimed. */
export async function dispatchChannelApproval(
  input: Record<string, unknown>,
  source: 'channel' | undefined,
  external: { answer(value: Record<string, unknown>): unknown } | undefined,
  respond: ((input: Record<string, unknown>) => Promise<unknown>) | undefined,
  record?: (reference: string, source: 'channel', decision: 'accept' | 'acceptForSession' | 'decline') => void,
): Promise<unknown> {
  const decision = ['accept', 'acceptForSession', 'decline'].includes(String(input.decision))
    ? input.decision as 'accept' | 'acceptForSession' | 'decline'
    : undefined
  try {
    const result = typeof input.reference === 'string' && input.reference.startsWith('acp-approval-')
      ? external?.answer(input) ?? { status: 'expired' }
      : await respond?.(input) ?? { status: 'unavailable' }
    if (
      source && decision && typeof input.reference === 'string' && result && typeof result === 'object'
      && !Array.isArray(result) && (result as { status?: unknown }).status === 'submitted'
    ) record?.(input.reference, source, decision)
    return result
  } catch (error) {
    if (
      source && decision && typeof input.reference === 'string' && error instanceof Error
      && error.message === 'HEADLESS_APPROVAL_WRITE_UNCONFIRMED'
    ) record?.(input.reference, source, decision)
    throw error
  }
}
