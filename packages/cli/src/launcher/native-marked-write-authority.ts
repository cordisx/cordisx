import { validReservedNativeImage } from './native-submission-runtime-validation.js'
import { validLocalEffectiveOperation } from './native-effective-local-operation.js'
import { type PreparedOperation, requestKey, type SubmissionLease } from './native-submission-records.js'
import type {
  NativeReservedRequest,
  NativeSubmissionControllerOptions,
  NativeSubmissionScope,
} from './native-submission-controller-contracts.js'
import type { NativeProviderSelection } from '../renderer/native-provider-submission-policy.js'

export async function validPreparedService(input: {
  options: NativeSubmissionControllerOptions
  selection: NativeProviderSelection
  source: 'openai' | 'config' | 'managed' | 'remote' | undefined
  credential: SubmissionLease
  managedIdentity?: string | undefined
  validateLease(lease: SubmissionLease): Promise<boolean>
}): Promise<boolean> {
  const { options, selection, source, credential } = input
  const currentSource = () =>
    selection.providerId === 'openai' ? 'openai' : options.providerSource?.(selection.providerId)
  const matches = () => !source || !options.providerSource || currentSource() === source
  if (!matches() || !await input.validateLease(credential) || !matches()) return false
  if (source === 'managed') {
    const identity = await options.readManagedIdentity?.(
      selection.providerId,
      credential.serviceGeneration,
      selection.model,
    )
    if (!identity || input.managedIdentity && identity !== input.managedIdentity) return false
    if (
      await options.readManagedIdentity?.(selection.providerId, credential.serviceGeneration, selection.model)
        !== identity
    ) return false
  }
  return matches()
}

/** Preserve the consumed operation while checking its existing service at the final handoff. */
export function nativeMarkedWriteAuthority(input: {
  options: NativeSubmissionControllerOptions
  operations: Map<string, PreparedOperation>
  disposed(): boolean
  now(): number
  release(operation: PreparedOperation): Promise<void>
  validSelection(selection: NativeProviderSelection): Promise<boolean>
  validateLease(lease: SubmissionLease): Promise<boolean>
  revalidateSelection(operation: PreparedOperation, scope: NativeSubmissionScope): boolean
  revalidateRuntime(operation: PreparedOperation, scope: NativeSubmissionScope, idle: boolean): Promise<boolean>
}) {
  const { options, operations } = input
  const lookup = (request: NativeReservedRequest, state: 'reserved' | 'consumed') => {
    let key: string
    try {
      key = requestKey(request.requestId)
    } catch {
      return undefined
    }
    const operation = operations.get(request.operationToken)
    return operation?.state === state && operation.request?.key === key ? operation : undefined
  }
  return {
    async authorize(request: NativeReservedRequest): Promise<boolean | 'image-unavailable'> {
      const operation = lookup(request, 'reserved')
      if (input.disposed() || !operation) return false
      const scope = operation.boundScope ?? operation.scope
      if (
        operation.expiresAt <= input.now() || !input.revalidateSelection(operation, scope)
        || !await input.validSelection(operation.pending) || !await input.validateLease(operation.credential)
        || !await input.revalidateRuntime(operation, scope, true)
        || !await validLocalEffectiveOperation(operation, scope, options)
        || input.disposed() || operation.expiresAt <= input.now()
        || lookup(request, 'reserved') !== operation || !input.revalidateSelection(operation, scope)
      ) {
        await input.release(operation)
        return false
      }
      const image = await validReservedNativeImage({
        hasImage: request.hasImage,
        selection: operation.pending,
        validate: options.validateImageSelection,
        stillCurrent: async () =>
          await input.validateLease(operation.credential) && await input.revalidateRuntime(operation, scope, true)
          && !input.disposed() && operation.expiresAt > input.now()
          && lookup(request, 'reserved') === operation && input.revalidateSelection(operation, scope),
      })
      if (image !== true) {
        await input.release(operation)
        return image
      }
      operation.state = 'consumed'
      return true
    },
    async validateForWrite(request: NativeReservedRequest): Promise<boolean> {
      const operation = lookup(request, 'consumed')
      if (input.disposed() || !operation) return false
      const source = operation.serviceSource ?? operation.localSource
      const current = () => {
        if (input.disposed() || lookup(request, 'consumed') !== operation) return false
        const currentSource = operation.pending.providerId === 'openai'
          ? 'openai'
          : options.providerSource?.(operation.pending.providerId)
        if (source && options.providerSource && currentSource !== source) return false
        try {
          const snapshot = options.selection.snapshot(operation.boundScope ?? operation.scope)
          const selection = snapshot.pending ?? snapshot.effective
          return (!snapshot.pendingProviderIntent
            || snapshot.pendingProviderIntent.providerId === operation.pending.providerId)
            && selection.providerId === operation.pending.providerId && selection.model === operation.pending.model
        } catch {
          return false
        }
      }
      return current() && await validPreparedService({
        options,
        selection: operation.pending,
        source,
        credential: operation.credential,
        managedIdentity: operation.localServiceIdentity,
        validateLease: input.validateLease,
      }) && current()
    },
  }
}
