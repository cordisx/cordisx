import type {
  NativeSubmissionController,
  NativeSubmissionControllerOptions,
} from './native-submission-controller-contracts.js'
import { type Confirmation, type PreparedOperation, sameScope } from './native-submission-records.js'

export async function cancelNativeSubmission(input: Parameters<NativeSubmissionController['cancel']>[0], ports: {
  logicalTurns: NativeSubmissionControllerOptions['logicalTurns']
  confirmations: Map<string, Confirmation>
  operations: Map<string, PreparedOperation>
  releaseOperation(operation: PreparedOperation): Promise<void>
}) {
  const { confirmations, operations, releaseOperation } = ports
  if (ports.logicalTurns?.cancel(input.scope, input.id)) return true
  const confirmation = confirmations.get(input.id)
  if (confirmation !== undefined && sameScope(confirmation.scope, input.scope)) {
    confirmations.delete(input.id)
    return true
  }
  const operation = operations.get(input.id)
  if (operation === undefined || !sameScope(operation.scope, input.scope) || operation.state !== 'available') {
    return false
  }
  await releaseOperation(operation)
  return true
}

export async function expireNativeSubmissions(
  time: number,
  confirmations: Map<string, Confirmation>,
  operations: Map<string, PreparedOperation>,
  releaseOperation: (operation: PreparedOperation) => Promise<void>,
) {
  for (const [id, confirmation] of confirmations) if (confirmation.expiresAt <= time) confirmations.delete(id)
  for (const operation of [...operations.values()]) {
    if (operation.state === 'available' && operation.expiresAt <= time) await releaseOperation(operation)
  }
}
