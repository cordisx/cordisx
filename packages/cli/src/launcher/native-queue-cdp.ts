import type {
  NativeProviderSelection,
  NormalizedNativeSubmissionAction,
} from '../renderer/native-provider-submission-policy.js'
import type { NativeSubmissionScope } from './native-submission-controller.js'
import { text } from './native-submission-cdp-validation.js'
import { traceNativeHostCheck, traceNativeHostPrepare, traceNativeHostStep } from './native-send-host-diagnostics.js'

/** An optional authority is installed only for an authenticated remote owner. */
export interface NativeQueueCdpAuthority {
  isRemote(selection: NativeProviderSelection): boolean
  prepare(
    scope: NativeSubmissionScope,
    action: { kind: 'queue' | 'steer'; threadId: string; textDigest: string; payloadDigest: string },
  ): Promise<{
    admission: string
  }>
  bind(
    scope: NativeSubmissionScope,
    admission: string,
    threadId: string,
    queueId: string,
    digest: string,
    textDigest: string,
    contextDigest: string,
    previous?: { readonly ticket: string; readonly contextDigest: string },
    diagnostic?: (check: 'admission' | 'text' | 'payload', valid: boolean) => void,
    compactImage?: { readonly shape: string; readonly bytes: string },
  ): Promise<{
    ticket: string
  }>
}

export async function queueCdpOperation(input: {
  readonly authority: NativeQueueCdpAuthority | undefined
  readonly operation: string
  readonly scope: NativeSubmissionScope
  readonly action?: NormalizedNativeSubmissionAction
  readonly selection: NativeProviderSelection | undefined
  readonly params: Record<string, unknown> | undefined
}): Promise<{ handled: false } | { handled: true; value: unknown }> {
  const { authority, operation, scope, action, selection, params } = input
  if (operation === 'queueBind') {
    if (
      !authority || !scope.threadId || params?.threadId !== scope.threadId || !text(params.admission, 256)
      || !text(params.queueId) || typeof params.payloadDigest !== 'string'
      || !/^[0-9a-f]{64}$/u.test(params.payloadDigest)
      || typeof params.textDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(params.textDigest)
      || typeof params.contextDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(params.contextDigest)
    ) throw new Error('Queue binding unavailable')
    const image = params.compactImage as { shape: string; bytes: string } | undefined
    if (
      image !== undefined && (params.diagnosticKind !== 'queue' || params.previous !== undefined || !image
        || typeof image.shape !== 'string' || !/^[0-9a-f]{64}$/u.test(image.shape)
        || typeof image.bytes !== 'string' || !/^[0-9a-f]{64}$/u.test(image.bytes))
    ) throw new Error('Invalid queued image binding')
    const previous = params.previous
    if (
      previous !== undefined && (
        previous === null || typeof previous !== 'object' || Array.isArray(previous)
        || Object.keys(previous as Record<string, unknown>).sort().join(',') !== 'contextDigest,ticket'
        || !text((previous as Record<string, unknown>).ticket, 256)
        || typeof (previous as Record<string, unknown>).contextDigest !== 'string'
        || !/^[0-9a-f]{64}$/u.test((previous as Record<string, unknown>).contextDigest as string)
      )
    ) throw new Error('Queue promotion unavailable')
    const bound = await traceNativeHostPrepare(
      scope,
      params.diagnosticKind === 'steer' ? 'steer' : 'queue',
      () =>
        traceNativeHostStep(
          'queue-bind-authority',
          authority.bind(
            scope,
            params.admission as string,
            scope.threadId!,
            params.queueId as string,
            params.payloadDigest as string,
            params.textDigest as string,
            params.contextDigest as string,
            previous as { ticket: string; contextDigest: string } | undefined,
            (check, valid) => traceNativeHostCheck(`queue-bind-${check}-match`, valid),
            image,
          ),
        ),
      { requestRef: params.diagnosticRequestRef, providerId: undefined },
    )
    return { handled: true, value: bound.ticket }
  }
  if (
    operation !== 'submissionPrepare' || !authority || !action
    || (action.intent !== 'queue' && action.intent !== 'steer') || !selection
    || !authority.isRemote(selection)
  ) return { handled: false }
  if (
    !scope.threadId || action.threadId !== scope.threadId || typeof params?.queueTextDigest !== 'string'
    || !/^[0-9a-f]{64}$/u.test(params.queueTextDigest)
    || typeof params.queuePayloadDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(params.queuePayloadDigest)
  ) throw new Error('Queue thread unavailable')
  const prepared = await traceNativeHostPrepare(
    scope,
    action.intent,
    () =>
      traceNativeHostStep(
        'queue-authority',
        authority.prepare(scope, {
          kind: action.intent as 'queue' | 'steer',
          threadId: scope.threadId!,
          textDigest: params.queueTextDigest as string,
          payloadDigest: params.queuePayloadDigest as string,
        }),
      ),
    { requestRef: params.diagnosticRequestRef, providerId: selection.providerId },
  )
  return { handled: true, value: { status: 'allow-queue', queueAdmission: prepared.admission, kind: action.intent } }
}
