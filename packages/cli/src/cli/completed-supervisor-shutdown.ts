import {
  processIdentityStatus,
  removeSupervisorStateIfCurrent,
  type SupervisorPaths,
  type SupervisorState,
} from './supervisor-state.js'
import { assertServiceCleanupReceipt } from './service-cleanup-receipt.js'

/** A durable cleanup receipt is not a live service. Recover only under the startup operation lock. */
export async function retireCompletedSupervisorShutdown(
  paths: SupervisorPaths,
  state: SupervisorState,
): Promise<boolean> {
  if (state.mode !== 'service' || state.phase !== 'stopping' || state.serviceCleanup !== 'completed') return false
  if ((state.hostPid === undefined) !== (state.hostProcessStartedAt === undefined)) {
    throw new Error('incomplete CordisX shutdown Host identity')
  }
  const owner = await processIdentityStatus(state.pid, state.processStartedAt)
  const host = state.hostPid !== undefined && state.hostProcessStartedAt !== undefined
    ? await processIdentityStatus(state.hostPid, state.hostProcessStartedAt)
    : 'dead'
  if (owner === 'unknown' || host === 'unknown') {
    throw new Error('unable to verify the completed CordisX shutdown process identities')
  }
  if (owner !== 'dead' || host !== 'dead') return false
  assertServiceCleanupReceipt(state, state)
  if (!await removeSupervisorStateIfCurrent(paths, state)) {
    throw new Error('CordisX service owner changed while retiring completed shutdown')
  }
  return true
}
