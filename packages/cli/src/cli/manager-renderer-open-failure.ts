/** Safe classifications only. Never forward arbitrary RPC text, IDs, grants, or payloads to HTTP. */
const ownerOpenFailures = [
  'browser-identity-invalid',
  'browser-identity-expired-or-future',
  'browser-identity-used',
  'legacy-tombstone-capacity',
  'timed-tombstone-capacity',
  'revocation-window-fenced',
  'owner-unavailable',
  'gateway-unconfirmed',
  'open-in-flight',
  'pending-open-capacity',
  'renderer-capacity',
  'mutation-reserved',
  'mutation-fenced',
  'write-unconfirmed',
  'retirement-unconfirmed',
  'retirement-pending',
  'peer-unavailable',
] as const

export type ManagerOwnerOpenFailure = typeof ownerOpenFailures[number]
export type ManagerWebOpenFailure =
  | ManagerOwnerOpenFailure
  | 'owner-refused'
  | 'owner-reply-invalid'
  | 'owner-result-unknown'
  | 'session-retired'
  | 'gateway-unavailable'
  | 'invalid-open-request'

export function isManagerOwnerOpenFailure(value: unknown): value is ManagerOwnerOpenFailure {
  return ownerOpenFailures.some(code => code === value)
}
