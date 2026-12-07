// Fixed diagnostic vocabulary. Never forward a provider error, message, scope or credential.
export const nativeSendFailureCodes = [
  'CX-SEND-INTENT',
  'CX-SEND-BUSY',
  'CX-SEND-READ-TIMEOUT',
  'CX-SEND-PROJECTION',
  'CX-SEND-SCOPE',
  'CX-SEND-CONTROLS',
  'CX-SEND-MODEL',
  'CX-SEND-SYNC',
  'CX-SEND-ADMISSION',
  'CX-SEND-CONFIRM',
  'CX-SEND-SWITCH',
  'CX-SEND-UNKNOWN',
  'CX-SEND-PROVIDER',
  'CX-SEND-EXACT-AUTH',
  'CX-SEND-EXECUTION-STATE',
  'CX-SEND-IMAGE',
] as const

export type NativeSendFailureCode = typeof nativeSendFailureCodes[number]

export function isNativeSendFailureCode(value: unknown): value is NativeSendFailureCode {
  return nativeSendFailureCodes.some(code => code === value)
}

export function nativeSendFailureCode(reason: unknown): NativeSendFailureCode {
  if (isNativeSendFailureCode(reason)) return reason
  switch (reason) {
    case 'unsupported-submission-intent':
      return 'CX-SEND-INTENT'
    case 'provider-switch-reconciliation-required':
      return 'CX-SEND-CONFIRM'
    case 'provider-switch-unsupported':
      return 'CX-SEND-SWITCH'
    case 'provider-preparation-failed':
      return 'CX-SEND-PROVIDER'
    case 'scope-mismatch':
      return 'CX-SEND-SCOPE'
    case 'unknown-token':
    case 'request-mismatch':
    case 'expired-token':
    case 'stale-operation':
      return 'CX-SEND-ADMISSION'
    case 'unknown-provider':
      return 'CX-SEND-MODEL'
    default:
      return 'CX-SEND-UNKNOWN'
  }
}
