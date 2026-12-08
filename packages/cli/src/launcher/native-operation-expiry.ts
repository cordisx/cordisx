import type { Confirmation, PreparedOperation } from './native-submission-records.js'

/** Retire only unused admissions, leaving in-flight sends to finish or resolve uncertainly. */
export async function expireNativeOperations(input: {
  now: number
  confirmations: Map<string, Confirmation>
  operations: Map<string, PreparedOperation>
  release(operation: PreparedOperation): Promise<void>
}): Promise<void> {
  for (const [id, confirmation] of input.confirmations) {
    if (confirmation.expiresAt <= input.now) input.confirmations.delete(id)
  }
  for (const operation of [...input.operations.values()]) {
    if (operation.state === 'available' && operation.expiresAt <= input.now) await input.release(operation)
  }
}
