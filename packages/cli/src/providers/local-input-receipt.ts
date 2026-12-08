import type { CordisXPlatformInputReceiptV1, CordisXPlatformSessionRef } from '../contracts.js'

/** Legacy turn history assigns independent item IDs; native RPC proves acceptance only. */
export function acceptedInput(
  session: CordisXPlatformSessionRef,
  turnId: string,
  action: 'submit' | 'steer',
  inputId: string,
): CordisXPlatformInputReceiptV1 {
  return {
    contract: 'cordisx.platform-input-receipt/v1',
    schemaVersion: 1,
    session,
    turnId,
    action,
    inputId,
    status: 'accepted',
  }
}
