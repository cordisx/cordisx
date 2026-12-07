/** Native structured provider failures occur before a model turn is accepted. */
export function nativeProviderFailure(message) {
  if (message?.error?.code !== -32600) return undefined
  const data = message.error.data
  if (!['modelProviderNotConfigured', 'modelProviderMismatch'].includes(data?.type)) return undefined
  if (typeof data.modelProvider !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/u.test(data.modelProvider)) return undefined
  if (
    data.type === 'modelProviderMismatch'
    && (typeof data.currentModelProvider !== 'string' || data.currentModelProvider === data.modelProvider)
  ) return undefined
  return data.modelProvider
}

/** Compatibility for native versions that expose a missing provider as plain configuration text. */
export function missingManagedProvider(message) {
  const structured = nativeProviderFailure(message)
  if (structured !== undefined) return structured
  if (message?.error?.code !== -32600 || typeof message.error.message !== 'string') return undefined
  const match = /^failed to load configuration: Model provider `([^`\0\r\n]{1,128})` not found$/u.exec(
    message.error.message,
  )
  return match?.[1]
}

/** Only a refusal constructed here may claim the intermediary rejected before dispatch. */
export function unmarkedAdmissionError(result) {
  if (result === true) return undefined
  if (result === 'image-unavailable') return 'CX-SEND-IMAGE'
  return result === false ? 'CX-SEND-EXACT-AUTH' : 'CX-SEND-PROVIDER'
}

const admissionMessages = {
  'CX-SEND-IMAGE': 'Not sent: image support for the selected model could not be confirmed or is unavailable.',
  'CX-SEND-PROVIDER': 'Not sent: the Host could not check the current provider or connection.',
  'CX-SEND-SCOPE': 'Not sent: the Host could not verify the current Desktop session, active turn, or provider binding.',
  'CX-SEND-EXACT-AUTH':
    'Not sent: the Host could not associate this submission with the current managed-provider send context. Check the Host diagnostics for this code.',
  'CX-SEND-ADMISSION': 'Managed first turn is missing its Send association. Original request was not sent.',
  'CX-SEND-EXECUTION-STATE': 'Not sent: native and saved execution settings need reconciliation.',
}

export function nativeAdmissionError(code) {
  if (!Object.hasOwn(admissionMessages, code)) throw new Error('Invalid native admission error')
  return { code: -32000, message: `${admissionMessages[code]} (${code})`, data: { code } }
}

export function nativeAdmissionErrorCode(error) {
  const code = error?.data?.code
  return error?.code === -32000 && typeof code === 'string' && Object.hasOwn(admissionMessages, code) ? code : undefined
}

export function nativeExecutionForwardError(error) {
  if (error?.code === 'EXECUTION_STATE_UNCONFIRMED_NOT_WRITTEN') return nativeAdmissionError('CX-SEND-EXECUTION-STATE')
  if (error?.code === 'EXECUTION_SETTINGS_NOT_WRITTEN') {
    return { code: -32000, message: 'Chat settings changed before send; the original request was not sent.' }
  }
}

/** Reserve the pre-dispatch code for errors emitted by the Host itself. */
export function sanitizeNativeExecutionError(message, originalLine) {
  if (message?.error?.data?.code !== 'CX-SEND-EXECUTION-STATE') return originalLine
  delete message.error.data.code
  return JSON.stringify(message)
}
