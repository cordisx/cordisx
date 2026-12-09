import type { QueueBindDiagnostic } from './native-send-diagnostics.js'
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
}, step?: QueueBindDiagnostic) {
  const before = ports.authority()
  const lifetime = ports.lifetime
  if (
    ports.disposed || !ports.channel.queueBind || input.threadId !== before.scope.threadId
    || !validToken(input.admission) || !input.queueId || input.queueId.length > 512
    || !ports.projection.available
    || (ports.projection.pending !== undefined && !ports.projection.pending.sendOnly)
    || ports.projection.pendingProviderIntent !== undefined || ports.intentUnacknowledged
  ) {
    step?.('queue-bind-client', 'failed')
    return undefined
  }
  step?.('queue-bind-client', 'ready')
  const binding = await prepareNativeQueueBinding(input, step)
  if (!binding || !ports.scopeCurrent(before.scope, lifetime)) return undefined
  let ticket: string | undefined
  try {
    ticket = await ports.channel.queueBind({
      scope: before.scope,
      admission: input.admission,
      threadId: input.threadId,
      queueId: input.queueId,
      ...binding,
      ...(step?.requestRef ? { diagnosticRequestRef: step.requestRef } : {}),
      ...(input.context && typeof input.context === 'object'
          && ['queue', 'steer'].includes(
            String((input.context as { __cordisxQueueKind?: unknown }).__cordisxQueueKind),
          )
        ? { diagnosticKind: (input.context as { __cordisxQueueKind: 'queue' | 'steer' }).__cordisxQueueKind }
        : {}),
    })
  } catch (error) {
    step?.('queue-bind-host', 'failed')
    throw error
  }
  step?.('queue-bind-host', validToken(ticket) ? 'ready' : 'failed')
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
