import type {
  MutableNativeSubmitAuthority,
  NativeProviderSelectionCommandChannel,
  NativeProviderSelectionProjection,
  NativeSubmissionScope,
} from './native-provider-selection-contracts.js'
import { validNativeOperationToken as validToken } from './native-provider-read-admission.js'
import { type NativeQueueBindInput, prepareNativeQueueBinding } from './native-queue-bind-prepare.js'

export async function bindNativeQueueClient(input: Readonly<NativeQueueBindInput>, ports: {
  authority(): MutableNativeSubmitAuthority
  lifetime: number
  disposed: boolean
  channel: NativeProviderSelectionCommandChannel
  projection: NativeProviderSelectionProjection
  intentUnacknowledged: boolean
  scopeCurrent(scope: NativeSubmissionScope, lifetime: number): boolean
}) {
  const before = ports.authority()
  const lifetime = ports.lifetime
  if (
    ports.disposed || !ports.channel.queueBind || input.threadId !== before.scope.threadId
    || !validToken(input.admission) || !input.queueId || input.queueId.length > 512
    || !ports.projection.available || ports.projection.pending !== undefined
    || ports.projection.pendingProviderIntent !== undefined || ports.intentUnacknowledged
  ) return undefined
  const binding = await prepareNativeQueueBinding(input)
  if (!binding || !ports.scopeCurrent(before.scope, lifetime)) return undefined
  const ticket = await ports.channel.queueBind({
    scope: before.scope,
    admission: input.admission,
    threadId: input.threadId,
    queueId: input.queueId,
    ...binding,
  })
  return validToken(ticket) && ports.scopeCurrent(before.scope, lifetime) ? ticket : undefined
}

export function createNativeQueueClientPorts(
  authority: () => MutableNativeSubmitAuthority,
  lifetime: () => number,
  disposed: () => boolean,
  channel: () => NativeProviderSelectionCommandChannel,
  projection: () => NativeProviderSelectionProjection,
  intentUnacknowledged: () => boolean,
  scopeCurrent: (scope: NativeSubmissionScope, lifetime: number) => boolean,
) {
  return () => ({
    authority,
    lifetime: lifetime(),
    disposed: disposed(),
    channel: channel(),
    projection: projection(),
    intentUnacknowledged: intentUnacknowledged(),
    scopeCurrent,
  })
}
