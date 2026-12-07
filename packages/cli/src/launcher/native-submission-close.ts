/** Close every acquired resource in dependency order and report failures after retirement. */
export async function closeNativeSubmissionResources(steps: readonly (() => unknown)[]): Promise<void> {
  const failures: unknown[] = []
  for (const close of steps) {
    try {
      await close()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'Native submission resources failed to close')
}
