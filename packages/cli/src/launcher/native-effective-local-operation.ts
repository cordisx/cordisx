import { nativeProviderRequestConfig } from './native-provider-config.js'
import { type PreparedOperation, scopeKey, type SubmissionLease, validText } from './native-submission-records.js'
import type {
  NativeSubmissionControllerOptions,
  NativeSubmissionScope,
  NativeSubmissionSelectionSnapshot,
} from './native-submission-controller-contracts.js'
import type { NormalizedNativeSubmissionAction } from '../renderer/native-provider-submission-policy.js'

/** Bind an existing native thread's ordinary send without mutating its model selector. */
export async function prepareNativeEffectiveLocalOperation(input: {
  scope: NativeSubmissionScope
  action: NormalizedNativeSubmissionAction
  snapshot: NativeSubmissionSelectionSnapshot
  options: NativeSubmissionControllerOptions
  source: 'openai' | 'config' | 'managed'
  now: () => number
  ttlMs: number
  createId: () => string
  current: () => boolean
  hasToken: (token: string) => boolean
}): Promise<PreparedOperation | undefined> {
  const { scope, action, snapshot, options, source } = input
  let credential: SubmissionLease | undefined
  let localServiceIdentity: string | undefined
  try {
    if (!options.readThreadProvider || !input.current()) return undefined
    const validate = async () =>
      source === 'openai' || options.providerSource?.(snapshot.effective.providerId) === source
    let configOverrides: Readonly<Record<string, unknown>> = {}
    if (source === 'managed') {
      const managed = await options.credentials.prepare(snapshot.effective.providerId)
      credential = { ...managed, validate }
      localServiceIdentity = await options.readManagedIdentity?.(
        snapshot.effective.providerId,
        managed.serviceGeneration,
      )
      if (!localServiceIdentity) {
        await credential.dispose()
        return undefined
      }
      configOverrides = nativeProviderRequestConfig(
        { ...snapshot.effective, selectionGeneration: snapshot.revision },
        managed,
      )
    } else {
      credential = { serviceGeneration: `native-${source}`, dispose() {}, validate }
      if (scope.threadId === undefined) {
        configOverrides = {
          ...(source === 'config' ? await options.prepareConfiguredProvider?.(snapshot.effective.providerId) : {}),
          model_provider: snapshot.effective.providerId,
          model: snapshot.effective.model,
        }
      }
    }
    const draftDocumentTimeOrigin = scope.threadId === undefined && scope.composerId !== undefined
        && options.runtime.captureDraftDocument !== undefined
      ? await options.runtime.captureDraftDocument(scope)
      : undefined
    if (
      scope.threadId === undefined && scope.composerId !== undefined
      && options.runtime.captureDraftDocument !== undefined && draftDocumentTimeOrigin === undefined
    ) {
      await credential.dispose()
      return undefined
    }
    if (!input.current()) {
      await credential.dispose()
      return undefined
    }
    const token = input.createId()
    if (!validText(token, 256) || token.length < 16 || input.hasToken(token)) {
      throw new Error('Invalid native operation id')
    }
    return {
      scope,
      scopeKey: scopeKey(scope),
      action,
      pending: { ...snapshot.effective, selectionGeneration: snapshot.revision },
      selectionRevision: snapshot.revision,
      expiresAt: input.now() + input.ttlMs,
      token,
      localEffective: true,
      localSource: source,
      ...(localServiceIdentity === undefined ? {} : { localServiceIdentity }),
      ...(draftDocumentTimeOrigin === undefined ? {} : { draftDocumentTimeOrigin }),
      configOverrides,
      serviceGeneration: credential.serviceGeneration,
      credential,
      selectionState: 'effective',
      state: 'available',
    }
  } catch {
    await credential?.dispose()
    return undefined
  }
}

/** Move the draft selection into its real thread before issuing its first native turn. */
export function adoptLocalEffectiveDraft(
  selection: NativeSubmissionControllerOptions['selection'],
  operation: PreparedOperation,
  boundScope: NativeSubmissionScope,
): boolean {
  return operation.localEffective !== true || operation.scope.threadId !== undefined
    || selection.adoptCreated?.(operation.scope, boundScope, operation.selectionRevision, operation.pending) === true
}

/** Verify the thread and its managed service generation at the final write boundary. */
export async function validLocalEffectiveOperation(
  operation: PreparedOperation,
  scope: NativeSubmissionScope,
  options: NativeSubmissionControllerOptions,
): Promise<boolean> {
  if (operation.localEffective !== true) return true
  if (
    scope.threadId !== undefined
    && await options.readThreadProvider?.(scope.threadId) !== operation.pending.providerId
  ) return false
  return operation.localSource !== 'managed' || operation.localServiceIdentity !== undefined
      && await options.readManagedIdentity?.(operation.pending.providerId, operation.serviceGeneration)
        === operation.localServiceIdentity
}
