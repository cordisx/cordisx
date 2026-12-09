import { expireNativeOperations } from './native-operation-expiry.js'
import { adoptLocalEffectiveDraft, prepareNativeEffectiveLocalOperation } from './native-effective-local-operation.js'
import { nativeMarkedWriteAuthority, validPreparedService } from './native-marked-write-authority.js'
import { revalidateNativeOperationSelection } from './native-operation-selection-readback.js'
import { releaseNativeThreadBinding } from './native-thread-resume-binding.js'
import { prepareNativeEditBranch } from './native-submission-edit-branch.js'
import { logicalSubmissionConfirmation, prepareLogicalConfirmation } from './native-logical-submission-confirmation.js'
import { nativeDispatchCorrelation, traceNativeHostStep } from './native-send-host-diagnostics.js'
import { desktopLogicalNavigation, desktopLogicalNeighbors } from './desktop-logical-navigation.js'
import { nativeSubmissionConfirmation } from './native-submission-confirmation.js'
import { createNativeRemotePrepare } from './native-submission-remote-prepare.js'
import {
  borrowRemoteBinding,
  borrowRemoteQueueBinding,
  boundRemoteIdentity,
} from './native-submission-remote-binding.js'
import { nativeProviderConfig, nativeProviderRequestConfig } from './native-provider-config.js'
export { nativeProviderConfig } from './native-provider-config.js'
import { randomUUID } from 'node:crypto'
import { createNativeInterruptedResumeGuard } from './native-interrupted-resume-guard.js'
import { nativeThreadSwitchReason } from './native-thread-switch-error.js'
import { prepareNativeContinuation } from './native-submission-continuation.js'
import {
  createdNativeOperationScope,
  revalidateNativeOperationRuntime,
  validNativeOperationSelection,
  validNativePendingSelection,
  validNativeSubmissionLease,
  validNativeSubmissionSelection,
} from './native-submission-runtime-validation.js'
import {
  decideNativeProviderSubmission,
  type NativeProviderSelection,
  type NormalizedNativeSubmissionAction,
} from '../renderer/native-provider-submission-policy.js'

export type {
  NativeExistingThreadSwitch,
  NativeMarkedRequest,
  NativeMarkedRequestConsumption,
  NativeProviderCredentialBroker,
  NativeProviderCredentialLease,
  NativeReservedRequest,
  NativeSubmissionConfirmation,
  NativeSubmissionController,
  NativeSubmissionControllerOptions,
  NativeSubmissionPreparation,
  NativeSubmissionRuntimeAuthority,
  NativeSubmissionScope,
  NativeSubmissionSelectionAuthority,
  NativeSubmissionSelectionSnapshot,
  NativeThreadResumePreparation,
} from './native-submission-controller-contracts.js'
import type {
  NativeMarkedRequest,
  NativeSubmissionConfirmation,
  NativeSubmissionController,
  NativeSubmissionControllerOptions,
  NativeSubmissionPreparation,
  NativeSubmissionScope,
  NativeSubmissionSelectionSnapshot,
} from './native-submission-controller-contracts.js'

import {
  type ActiveBinding,
  bindingKey,
  type Confirmation,
  nativeOperationLifetimes,
  type PreparedBase,
  type PreparedOperation,
  type PreparedThreadResume,
  remoteConfig,
  requestKey,
  sameScope,
  scopeKey,
  type SubmissionLease,
  validText,
} from './native-submission-records.js'

/** Host-only, target-scoped, non-persistent native submission authority. */
export function createNativeSubmissionController(
  options: NativeSubmissionControllerOptions,
): NativeSubmissionController {
  const { operationTtlMs, confirmationTtlMs } = nativeOperationLifetimes(options)
  const now = options.now ?? Date.now
  const validSelection = (selection: NativeProviderSelection) => validNativeSubmissionSelection(options, selection)
  const createId = options.createId ?? randomUUID
  const confirmations = new Map<string, Confirmation>()
  const operations = new Map<string, PreparedOperation>()
  const bindings = new Map<string, ActiveBinding>()
  const threadResumes = new Map<string, PreparedThreadResume>()
  let disposed = false
  const preparations = new Map<AbortController, NativeSubmissionScope>()
  const validateLease = (lease: SubmissionLease) => validNativeSubmissionLease(lease)
  const prepareRemote = createNativeRemotePrepare(preparations, () => disposed, options.prepareRemoteProvider)
  const resumes = createNativeInterruptedResumeGuard(options, () => disposed, () => operations.values())
  const releaseOperation = async (operation: PreparedOperation): Promise<void> => {
    if (operations.get(operation.token) !== operation) return
    operations.delete(operation.token)
    options.logicalTurns?.cancelAttached(operation.token)
    try {
      if (
        operation.continuationThreadId !== undefined && operation.state !== 'consumed' && !operation.logicalContinuation
      ) {
        await options.existingThread.discardContinuation?.({
          threadId: operation.continuationThreadId,
          operationToken: operation.token,
        })
      }
    } finally {
      if (![...bindings.values()].some(binding => binding.credential === operation.credential)) {
        await operation.credential.dispose()
      }
    }
  }
  const replaceBinding = async (binding: ActiveBinding): Promise<void> => {
    const key = bindingKey(binding.threadId)
    const prior = bindings.get(key)
    bindings.set(key, binding)
    if (prior !== undefined && prior.credential !== binding.credential) await prior.credential.dispose()
  }
  const expire = () => expireNativeOperations({ now: now(), confirmations, operations, release: releaseOperation })
  const revalidateSelection = (prepared: PreparedBase): boolean =>
    validNativePendingSelection(options.selection, prepared)
  const revalidateOperationSelection = (operation: PreparedOperation, currentScope: NativeSubmissionScope): boolean =>
    operation.editBranch
      ? revalidateNativeOperationSelection(operation, currentScope, {
        snapshot: scope => options.selection.snapshot(scope),
        revalidatePending: revalidateSelection,
      })
      : validNativeOperationSelection(options.selection, operation, currentScope, revalidateSelection)
  const revalidateOperationRuntime = async (
    operation: PreparedOperation,
    scope: NativeSubmissionScope,
    requireIdle: boolean,
  ): Promise<boolean> => await revalidateNativeOperationRuntime(options.runtime, operation, scope, requireIdle)
  const createdOperationScope = (operation: PreparedOperation, threadId: string) =>
    createdNativeOperationScope(options.runtime, operation, threadId)
  const prepareOperation = async (prepared: PreparedBase): Promise<PreparedOperation | undefined> => {
    let credential: SubmissionLease | undefined
    try {
      if (!await validSelection(prepared.pending) || !revalidateSelection(prepared)) return undefined
      let configOverrides: Readonly<Record<string, unknown>>
      const source = prepared.pending.providerId === 'openai'
        ? 'openai'
        : options.providerSource?.(prepared.pending.providerId)
      if (source === 'openai' || source === 'config') {
        // Codex owns built-in and config-backed authentication. Never synthesize a managed provider table.
        credential = { serviceGeneration: `native-${source}`, dispose() {} }
        configOverrides = Object.freeze({
          ...(source === 'config' ? await options.prepareConfiguredProvider?.(prepared.pending.providerId) : {}),
          model_provider: prepared.pending.providerId,
          model: prepared.pending.model,
          ...(prepared.action.reasoningEffort === undefined
            ? {}
            : { model_reasoning_effort: prepared.action.reasoningEffort }),
        })
      } else if (source === 'remote') {
        credential = await prepareRemote(prepared.pending, prepared.scope)
        configOverrides = Object.freeze({
          ...remoteConfig(prepared.pending, credential),
          ...(prepared.action.reasoningEffort === undefined
            ? {}
            : { model_reasoning_effort: prepared.action.reasoningEffort }),
        })
      } else if (source === 'managed' || options.providerSource === undefined) {
        const managed = await options.credentials.prepare(prepared.pending.providerId)
        credential = managed
        configOverrides = Object.freeze({
          ...nativeProviderRequestConfig(prepared.pending, managed),
          ...(prepared.action.reasoningEffort === undefined
            ? {}
            : { model_reasoning_effort: prepared.action.reasoningEffort }),
        })
      } else throw new Error('native provider is unknown')
      if (disposed || !revalidateSelection(prepared) || !await validateLease(credential)) {
        await credential.dispose()
        return undefined
      }
      const draftDocumentTimeOrigin = prepared.scope.threadId === undefined && prepared.scope.composerId !== undefined
          && options.runtime.captureDraftDocument !== undefined
        ? await options.runtime.captureDraftDocument(prepared.scope)
        : undefined
      if (
        prepared.scope.threadId === undefined && prepared.scope.composerId !== undefined
        && options.runtime.captureDraftDocument !== undefined && draftDocumentTimeOrigin === undefined
      ) {
        await credential.dispose()
        return undefined
      }
      if (disposed || !revalidateSelection(prepared) || !await validateLease(credential)) {
        await credential.dispose()
        return undefined
      }
      const token = createId()
      if (!validText(token, 256) || token.length < 16 || operations.has(token)) {
        await credential.dispose()
        return undefined
      }
      return {
        ...prepared,
        token,
        serviceSource: source ?? 'managed',
        configOverrides,
        serviceGeneration: credential.serviceGeneration,
        credential,
        selectionState: 'pending',
        state: 'available',
        ...(draftDocumentTimeOrigin === undefined ? {} : { draftDocumentTimeOrigin }),
      }
    } catch {
      await credential?.dispose()
      return undefined
    }
  }
  const clearMismatchedPending = (scope: NativeSubmissionScope, snapshot: NativeSubmissionSelectionSnapshot): void => {
    const pending = snapshot.pending
    if (pending === undefined || pending.threadId === scope.threadId) return
    options.selection.clearPending({
      scope,
      expectedRevision: snapshot.revision,
      pendingGeneration: pending.selectionGeneration,
    })
  }

  const prepareContinuation = (
    prepared: PreparedBase,
    logicalMode?: import('./desktop-logical-migration.js').DesktopLogicalMode,
    remember?: 'conversation' | 'profile' | 'inherit',
    channelCode?: string,
  ): Promise<NativeSubmissionPreparation> =>
    prepareNativeContinuation(prepared, {
      options,
      operations,
      operationTtlMs,
      ...(logicalMode ? { logicalMode } : {}),
      ...(remember ? { remember } : {}),
      ...(channelCode ? { channelCode } : {}),
      now,
      disposed: () => disposed,
      prepare: prepareOperation,
      revalidate: revalidateSelection,
      validateLease: operation => validateLease(operation.credential),
      release: releaseOperation,
    })

  const applyPreparedThreadSelection = async (prepared: PreparedBase): Promise<NativeSubmissionConfirmation> => {
    const operation = await prepareOperation(prepared)
    if (operation === undefined) return { kind: 'reject', reason: 'stale-operation' }
    try {
      if (
        !await options.runtime.revalidate(prepared.scope, true) || !await validSelection(prepared.pending)
        || disposed || !revalidateSelection(prepared) || !await validateLease(operation.credential)
      ) {
        throw new Error('native thread changed before switch')
      }
      await options.existingThread.switch({
        scope: prepared.scope,
        threadId: prepared.scope.threadId!,
        providerId: prepared.pending.providerId,
        model: prepared.pending.model,
        configOverrides: operation.configOverrides,
        serviceGeneration: operation.serviceGeneration,
        revalidateRestoration: async () =>
          !disposed && revalidateSelection(prepared)
          && await options.runtime.revalidate(prepared.scope, true),
      })
      // Resume already changed the live thread, even if its subsequent Send is cancelled.
      await replaceBinding({
        threadId: prepared.scope.threadId!,
        selection: prepared.pending,
        serviceGeneration: operation.serviceGeneration,
        credential: operation.credential,
      })
      if (!revalidateSelection(prepared)) throw new Error('selection changed during native thread switch')
      if (
        !options.selection.commitEffective({
          scope: prepared.scope,
          expectedRevision: prepared.selectionRevision,
          pendingGeneration: prepared.pending.selectionGeneration,
          selection: prepared.pending,
        })
      ) throw new Error('native effective selection commit was stale')
      const effective = options.selection.snapshot(prepared.scope)
      if (
        effective.effective.providerId !== prepared.pending.providerId
        || effective.effective.model !== prepared.pending.model
        || effective.pending !== undefined
      ) throw new Error('native effective selection acknowledgement differed')
      operation.selectionRevision = effective.revision
      operation.selectionState = 'effective'
      operation.expiresAt = now() + operationTtlMs
      operations.set(operation.token, operation)
      return {
        kind: 'allow-original',
        operationToken: operation.token,
        projection: {
          available: true,
          revision: effective.revision,
          effective: effective.effective,
        },
      }
    } catch (error) {
      if (![...bindings.values()].some(binding => binding.credential === operation.credential)) {
        await operation.credential.dispose()
      }
      return { kind: 'reject', reason: nativeThreadSwitchReason(error) ?? 'thread-switch-failed' }
    }
  }
  const marked = nativeMarkedWriteAuthority({
    options,
    operations,
    disposed: () => disposed,
    now,
    release: releaseOperation,
    validSelection,
    validateLease,
    revalidateSelection: revalidateOperationSelection,
    revalidateRuntime: revalidateOperationRuntime,
  })
  return {
    nativeManagedModelRoutingAvailable: false,
    nativeProviderContinuationAvailable: options.existingThread.continue !== undefined
      && options.selection.commitContinuation !== undefined,
    async commitSelection(scope) {
      if (disposed || scope.threadId === undefined) return { kind: 'reject', reason: 'stale-operation' }
      await expire()
      const snapshot = options.selection.snapshot(scope)
      const pending = snapshot.pending
      if (pending?.blockedReason) return { kind: 'reject', reason: pending.blockedReason }
      const selected = pending ?? snapshot.effective
      const startup = options.startup?.availability(selected.providerId, selected.model)
      if (startup !== undefined && !startup.available) {
        return { kind: 'reject', reason: 'thread-switch-failed', startupReason: startup.reason }
      }
      if (pending === undefined || pending.threadId !== scope.threadId) {
        return { kind: 'reject', reason: 'stale-operation' }
      }
      const prepared: PreparedBase = {
        ...(snapshot.pendingProviderIntent ? { intentGeneration: snapshot.pendingProviderIntent.generation } : {}),
        scope,
        scopeKey: scopeKey(scope),
        action: {
          operationId: createId(),
          operationGeneration: pending.selectionGeneration,
          intent: 'ordinary-send',
          threadId: scope.threadId,
        },
        pending,
        selectionRevision: snapshot.revision,
        expiresAt: now() + operationTtlMs,
      }
      const clearSelection = (): void => {
        if (options.providerSource?.(pending.providerId) === 'remote') return
        if (options.startup?.availability(pending.providerId, pending.model)?.available === false) return
        options.selection.clearPending({
          scope,
          expectedRevision: snapshot.revision,
          pendingGeneration: pending.selectionGeneration,
        })
      }
      if (!await options.runtime.revalidate(scope, true)) {
        clearSelection()
        return { kind: 'reject', reason: 'stale-operation' }
      }
      const operation = await prepareOperation(prepared)
      if (operation === undefined) {
        if (!await validSelection(pending)) clearSelection()
        return { kind: 'reject', reason: 'thread-switch-failed' }
      }
      try {
        if (
          !await options.runtime.revalidate(scope, true) || !await validSelection(pending)
          || disposed || !revalidateSelection(prepared) || !await validateLease(operation.credential)
        ) {
          throw new Error('native thread changed before switch')
        }
        await options.existingThread.switch({
          scope,
          threadId: scope.threadId,
          providerId: pending.providerId,
          model: pending.model,
          configOverrides: operation.configOverrides,
          serviceGeneration: operation.serviceGeneration,
          revalidateRestoration: async () =>
            !disposed && revalidateSelection(prepared)
            && await options.runtime.revalidate(scope, true),
        })
        await replaceBinding({
          threadId: scope.threadId,
          selection: pending,
          serviceGeneration: operation.serviceGeneration,
          credential: operation.credential,
        })
        if (
          !revalidateSelection(prepared)
          || !options.selection.commitEffective({
            scope,
            expectedRevision: snapshot.revision,
            pendingGeneration: pending.selectionGeneration,
            selection: pending,
          })
        ) throw new Error('native effective selection commit was stale')
        const effective = options.selection.snapshot(scope)
        if (
          effective.pending !== undefined || effective.effective.providerId !== pending.providerId
          || effective.effective.model !== pending.model
        ) throw new Error('native effective selection acknowledgement differed')
        return {
          kind: 'accepted',
          projection: { available: true, revision: effective.revision, effective: effective.effective },
        }
      } catch (error) {
        if (disposed || !revalidateSelection(prepared) || !await validSelection(pending)) clearSelection()
        if (![...bindings.values()].some(binding => binding.credential === operation.credential)) {
          await operation.credential.dispose()
        }
        return { kind: 'reject', reason: nativeThreadSwitchReason(error) ?? 'thread-switch-failed' }
      }
    },
    prepareSubmission: (scope, action) =>
      resumes.run(scope, action, async currentResume => {
        if (disposed) return { kind: 'reject', reason: 'stale-operation' }
        const selected = options.selection.snapshot(scope)
        if (selected.pendingProviderIntent) return { kind: 'reject', reason: 'provider-preparation-failed' }
        const desired = selected.pending ?? selected.effective
        const startup = options.startup?.availability(desired.providerId, desired.model)
        if (startup !== undefined && !startup.available) {
          return { kind: 'reject', reason: 'provider-preparation-failed', startupReason: startup.reason }
        }
        const key = scopeKey(scope)
        if (scope.threadId !== action.threadId) return { kind: 'reject', reason: 'scope-mismatch' }
        await traceNativeHostStep('operation-cleanup', expire())
        const snapshot = options.selection.snapshot(scope)
        if (snapshot.pendingProviderIntent) return { kind: 'reject', reason: 'provider-preparation-failed' }
        if (!await currentResume(snapshot)) return { kind: 'reject', reason: 'provider-preparation-failed' }
        clearMismatchedPending(scope, snapshot)
        if (snapshot.pending !== undefined && snapshot.pending.threadId !== scope.threadId) {
          return { kind: 'reject', reason: 'scope-mismatch' }
        }
        if (snapshot.pending?.blockedReason) return { kind: 'reject', reason: snapshot.pending.blockedReason }
        if (action.editTurnId !== undefined) {
          return await prepareNativeEditBranch({
            options,
            scope,
            action,
            snapshot,
            operations,
            prepareRemote,
            validSelection,
            validateLease,
            revalidateOperationSelection,
            releaseOperation,
            createId,
            now,
            operationTtlMs,
            disposed: () => disposed,
          })
        }
        const decision = decideNativeProviderSubmission(snapshot.pending, action)
        if (decision.kind === 'pass-through') {
          if (scope.threadId && action.intent === 'ordinary-send' && options.logicalTurns) {
            const logical = await traceNativeHostStep('logical-prepare', options.logicalTurns.prepare(scope))
            if (logical.state === 'unavailable') return { kind: 'reject', reason: 'provider-preparation-failed' }
            if (logical.state === 'issued') {
              try {
                const valid = options.providerSource?.(snapshot.effective.providerId) !== 'remote'
                  && await validSelection(snapshot.effective) && await options.runtime.revalidate(scope, true)
                const current = options.selection.snapshot(scope)
                if (
                  !disposed && valid && current.revision === snapshot.revision && current.pending === undefined
                  && current.pendingProviderIntent === undefined
                ) {
                  return { kind: 'allow-logical-turn', operationToken: logical.token }
                }
              } catch { /* Fail closed if the owning scope disappears. */ }
              options.logicalTurns.cancel(scope, logical.token)
              return { kind: 'reject', reason: 'provider-preparation-failed' }
            }
          }
          if (options.providerSource?.(snapshot.effective.providerId) === 'remote') {
            if (['unknown-submission', 'edit-retry', 'non-submission'].includes(action.intent)) {
              return { kind: 'reject', reason: 'unsupported-submission-intent' }
            }
            if (
              !await traceNativeHostStep('provider-selection', validSelection(snapshot.effective))
              || !await traceNativeHostStep('native-scope', options.runtime.revalidate(scope, true))
            ) {
              return { kind: 'reject', reason: 'provider-preparation-failed' }
            }
            let credential: SubmissionLease | undefined
            let borrowed = false
            try {
              credential = await traceNativeHostStep(
                'provider-binding',
                borrowRemoteBinding(bindings, scope.threadId, snapshot.effective, () => disposed),
              )
              borrowed = credential !== undefined
              credential ??= await traceNativeHostStep('provider-connect', prepareRemote(snapshot.effective, scope))
              if (
                (!borrowed && !await traceNativeHostStep('provider-lease', validateLease(credential))) || disposed
                || options.selection.snapshot(scope).revision !== snapshot.revision
              ) {
                throw new Error('Remote effective selection changed')
              }
              if (!borrowed && scope.threadId !== undefined) {
                if (!await traceNativeHostStep('native-scope', options.runtime.revalidate(scope, true))) {
                  throw new Error('Remote scope changed')
                }
                await traceNativeHostStep(
                  'thread-resume',
                  options.existingThread.switch({
                    scope,
                    threadId: scope.threadId,
                    providerId: snapshot.effective.providerId,
                    model: snapshot.effective.model,
                    configOverrides: remoteConfig(snapshot.effective, credential),
                    serviceGeneration: credential.serviceGeneration,
                  }),
                )
                if (
                  disposed || options.selection.snapshot(scope).revision !== snapshot.revision
                  || !await validateLease(credential)
                ) {
                  throw new Error('Remote resume acknowledgement stale')
                }
              }
              const token = createId()
              const draftDocumentTimeOrigin = scope.threadId === undefined && scope.composerId !== undefined
                  && options.runtime.captureDraftDocument !== undefined
                ? await options.runtime.captureDraftDocument(scope)
                : undefined
              if (
                scope.threadId === undefined && scope.composerId !== undefined
                && options.runtime.captureDraftDocument !== undefined && draftDocumentTimeOrigin === undefined
              ) {
                throw new Error('New draft document changed before admission')
              }
              if (!await currentResume(snapshot)) throw new Error('Interrupted turn changed before admission')
              operations.set(token, {
                scope,
                scopeKey: key,
                action,
                pending: { ...snapshot.effective, selectionGeneration: snapshot.revision },
                selectionRevision: snapshot.revision,
                expiresAt: now() + operationTtlMs,
                token,
                serviceSource: 'remote',
                configOverrides: remoteConfig(snapshot.effective, credential),
                credential,
                serviceGeneration: credential.serviceGeneration,
                selectionState: 'effective',
                state: 'available',
                ...(draftDocumentTimeOrigin === undefined ? {} : { draftDocumentTimeOrigin }),
              })
              return { kind: 'allow-original', operationToken: token }
            } catch {
              if (!borrowed) await credential?.dispose()
              return { kind: 'reject', reason: 'provider-preparation-failed' }
            }
          }
          if (!await traceNativeHostStep('provider-selection', validSelection(snapshot.effective))) {
            return { kind: 'reject', reason: 'provider-preparation-failed' }
          }
          const current = options.selection.snapshot(scope)
          if (disposed || current.revision !== snapshot.revision) return { kind: 'reject', reason: 'stale-operation' }
          if (!await currentResume(snapshot)) return { kind: 'reject', reason: 'provider-preparation-failed' }
          const localSource = snapshot.effective.providerId === 'openai'
            ? 'openai'
            : options.providerSource?.(snapshot.effective.providerId)
          if (
            action.intent === 'ordinary-send' && options.readThreadProvider && localSource && localSource !== 'remote'
          ) {
            const operation = await prepareNativeEffectiveLocalOperation({
              scope,
              action,
              snapshot,
              options,
              source: localSource,
              now,
              ttlMs: operationTtlMs,
              createId,
              current: () => !disposed && options.selection.snapshot(scope).revision === snapshot.revision,
              hasToken: token => operations.has(token),
            })
            if (!operation) return { kind: 'reject', reason: 'provider-preparation-failed' }
            operations.set(operation.token, operation)
            return { kind: 'allow-original', operationToken: operation.token }
          }
          return { kind: 'pass-through' }
        }
        if (decision.kind === 'reject') return { kind: 'reject', reason: decision.reason }
        const prepared: PreparedBase = {
          scope,
          scopeKey: key,
          action,
          pending: decision.prepared.pending,
          selectionRevision: snapshot.revision,
          expiresAt: now() + (scope.threadId === undefined ? operationTtlMs : confirmationTtlMs),
        }
        if (
          scope.threadId !== undefined && options.providerSource?.(prepared.pending.providerId) === 'remote'
          && prepared.pending.providerId === snapshot.effective.providerId
        ) {
          const result = await applyPreparedThreadSelection(prepared)
          return result.kind === 'allow-original' ? result : { kind: 'reject', reason: 'provider-preparation-failed' }
        }
        if (scope.threadId === undefined || decision.prepared.pending.providerId === snapshot.effective.providerId) {
          if (scope.threadId !== undefined && !await options.runtime.revalidate(scope, true)) {
            return { kind: 'reject', reason: 'stale-operation' }
          }
          const operation = await prepareOperation(prepared)
          if (operation === undefined) return { kind: 'reject', reason: 'provider-preparation-failed' }
          operations.set(operation.token, operation)
          return { kind: 'allow-original', operationToken: operation.token }
        }
        if (options.logicalMigration && options.logicalTurns) {
          return await prepareLogicalConfirmation(prepared, {
            migration: options.logicalMigration,
            canCommit: Boolean(options.selection.commitContinuation),
            disposed: () => disposed,
            revalidateSelection,
            createId,
            confirmations,
          })
        }
        if (options.existingThread.continue && options.selection.commitContinuation) {
          return await prepareContinuation(prepared)
        }
        if (decision.prepared.pending.sendOnly) {
          const result = await applyPreparedThreadSelection(prepared)
          return result.kind === 'allow-original' ? result : {
            kind: 'reject',
            reason: result.kind === 'reject' && (result.reason === 'provider-switch-unsupported'
                || result.reason === 'provider-switch-reconciliation-required')
              ? result.reason
              : 'provider-preparation-failed',
          }
        }
        const confirmationId = createId()
        if (!validText(confirmationId, 256) || confirmationId.length < 16 || confirmations.has(confirmationId)) {
          return { kind: 'reject', reason: 'provider-preparation-failed' }
        }
        confirmations.set(confirmationId, { ...prepared, id: confirmationId })
        return { kind: 'confirm', confirmationId, selectionRevision: snapshot.revision }
      }),
    confirmSubmission: nativeSubmissionConfirmation({
      disposed: () => disposed,
      expire,
      confirmations,
      now,
      revalidateSelection,
      runtime: options.runtime,
      apply: applyPreparedThreadSelection,
    }),
    confirmLogicalSubmission: logicalSubmissionConfirmation({
      disposed: () => disposed,
      expire,
      confirmations,
      now,
      revalidateSelection,
      runtime: options.runtime,
      prepareContinuation,
    }),
    logicalSourceNavigation: desktopLogicalNavigation({
      runtime: options.runtime,
      migration: options.logicalMigration,
      disposed: () => disposed,
    }),
    ...desktopLogicalNeighbors({
      runtime: options.runtime,
      migration: options.logicalMigration,
      disposed: () => disposed,
    }),
    async consumeMarkedRequest(request) {
      if (disposed) return { kind: 'reject', reason: 'unknown-token' }
      const operation = operations.get(request.operationToken)
      if (operation === undefined || operation.state !== 'available') return { kind: 'reject', reason: 'unknown-token' }
      let markedRequestKey: string
      try {
        markedRequestKey = requestKey(request.requestId)
      } catch {
        await releaseOperation(operation)
        return { kind: 'reject', reason: 'request-mismatch' }
      }
      if (operation.expiresAt <= now()) {
        await releaseOperation(operation)
        return { kind: 'reject', reason: 'expired-token' }
      }
      const newThread = operation.scope.threadId === undefined && operation.boundScope === undefined
      const threadId = operation.continuationThreadId ?? operation.boundScope?.threadId ?? operation.scope.threadId
      if (
        (newThread && (request.method !== 'thread/start' || request.threadId !== undefined))
        || (!newThread && (request.method !== 'turn/start' || request.threadId !== threadId))
        || (operation.action.intent === 'resume-interrupted' && request.resumeInterrupted !== true)
        || (operation.editBranch && request.editMessage !== true)
      ) {
        await releaseOperation(operation)
        return { kind: 'reject', reason: 'request-mismatch' }
      }
      operation.state = 'reserved'
      operation.request = {
        key: markedRequestKey,
        method: request.method,
        ...(request.threadId === undefined ? {} : { threadId: request.threadId }),
      }
      if (operation.boundScope?.threadId !== undefined && operation.draftDocumentTimeOrigin === undefined) {
        const adopted = await options.runtime.resolveCreatedScope(operation.scope, operation.boundScope.threadId)
        if (
          !adopted || disposed || operations.get(operation.token) !== operation
          || !options.selection.adoptScope(operation.boundScope, adopted)
        ) {
          await releaseOperation(operation)
          return { kind: 'reject', reason: 'request-mismatch' }
        }
        operation.boundScope = adopted
      }
      const currentScope = operation.boundScope ?? operation.scope
      if (
        disposed || operation.expiresAt <= now() || !revalidateOperationSelection(operation, currentScope)
        || !await validSelection(operation.pending) || !await validateLease(operation.credential)
        || !await revalidateOperationRuntime(operation, currentScope, true)
        || disposed || operation.expiresAt <= now()
        || operations.get(operation.token) !== operation || operation.state !== 'reserved'
        || !revalidateOperationSelection(operation, currentScope)
      ) {
        await releaseOperation(operation)
        return { kind: 'reject', reason: 'request-mismatch' }
      }
      return {
        kind: 'dispatch',
        ...nativeDispatchCorrelation(operation.action),
        ...(options.providerSource?.(operation.pending.providerId) === 'config'
          ? { providerSource: 'config' as const }
          : {}),
        configOverrides: operation.configOverrides,
        providerId: operation.pending.providerId,
        model: operation.pending.model,
        serviceGeneration: operation.serviceGeneration,
        ...(operation.action.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: operation.action.reasoningEffort }),
      }
    },
    authorizeMarkedRequest: marked.authorize,
    validateMarkedWrite: marked.validateForWrite,
    async completeMarkedRequest(input) {
      const operation = operations.get(input.operationToken)
      if (operation === undefined) return
      let completedRequestKey: string
      try {
        completedRequestKey = requestKey(input.requestId)
      } catch {
        return
      }
      if (operation.request?.key !== completedRequestKey) return
      if (!input.succeeded) {
        await releaseOperation(operation)
        return
      }
      if (operation.state !== 'consumed') return
      if (operation.editBranch && operation.continuationThreadId) {
        await replaceBinding({
          threadId: operation.continuationThreadId,
          selection: operation.pending,
          serviceGeneration: operation.serviceGeneration,
          credential: operation.credential,
        })
        operations.delete(operation.token)
        return
      }
      if (operation.continuationThreadId !== undefined) {
        const committed = options.selection.commitContinuation?.({
          sourceScope: operation.scope,
          threadId: operation.continuationThreadId,
          expectedRevision: operation.selectionRevision,
          pendingGeneration: operation.pending.selectionGeneration,
          selection: operation.pending,
        })
        if (committed) {
          await replaceBinding({
            threadId: operation.continuationThreadId,
            selection: operation.pending,
            serviceGeneration: operation.serviceGeneration,
            credential: operation.credential,
          })
        } else await operation.credential.dispose()
        operations.delete(operation.token)
        return
      }
      if (
        operation.selectionState === 'effective'
        && (operation.scope.threadId !== undefined || operation.boundScope !== undefined)
      ) {
        if (operation.credential.validate) {
          const bound = operation.scope.threadId === undefined
            ? input.boundThreadId === undefined
              ? undefined
              : await createdOperationScope(operation, input.boundThreadId)
            : operation.scope
          if (bound?.threadId && await revalidateOperationRuntime(operation, bound, false)) {
            await replaceBinding({
              threadId: bound.threadId,
              selection: operation.pending,
              serviceGeneration: operation.serviceGeneration,
              credential: operation.credential,
            })
          } else await releaseOperation(operation)
        }
        operations.delete(operation.token)
        return
      }
      const boundScope = operation.scope.threadId === undefined
        ? input.boundThreadId === undefined
          ? undefined
          : await createdOperationScope(operation, input.boundThreadId)
        : operation.scope
      if (
        boundScope?.threadId === undefined
        || !await revalidateOperationRuntime(operation, boundScope, false)
        || !adoptLocalEffectiveDraft(options.selection, operation, boundScope)
      ) {
        await operation.credential.dispose()
        operations.delete(operation.token)
        return
      }
      if (operation.selectionState === 'pending') {
        if (
          !revalidateSelection(operation)
          || !options.selection.commitEffective({
            scope: boundScope,
            sourceScope: operation.scope,
            expectedRevision: operation.selectionRevision,
            pendingGeneration: operation.pending.selectionGeneration,
            selection: operation.pending,
          })
        ) {
          await operation.credential.dispose()
          operations.delete(operation.token)
          return
        }
        const effective = options.selection.snapshot(boundScope)
        if (
          effective.pending !== undefined || effective.effective.providerId !== operation.pending.providerId
          || effective.effective.model !== operation.pending.model
        ) {
          await operation.credential.dispose()
          operations.delete(operation.token)
          return
        }
        operation.selectionRevision = effective.revision
      }
      await replaceBinding({
        threadId: boundScope.threadId,
        selection: operation.pending,
        serviceGeneration: operation.serviceGeneration,
        credential: operation.credential,
      })
      operation.boundScope = boundScope
      operation.selectionState = 'effective'
      operation.state = 'available'
      delete operation.request
      operation.expiresAt = now() + operationTtlMs
    },
    async prepareThreadResume(input) {
      const startup = options.startup?.availability(input.providerId, input.model)
      if (startup !== undefined && !startup.available) {
        return { kind: 'reject', reason: 'provider-preparation-failed', startupReason: startup.reason }
      }
      if (
        disposed || input.providerId === 'openai' || !validText(input.providerId, 128)
        || !validText(input.model, 512) || !validText(input.threadId, 512)
      ) return { kind: 'reject', reason: 'unknown-provider' }
      const source = options.providerSource?.(input.providerId)
      if (input.managedOnly && source !== 'managed' && source !== 'remote') {
        return { kind: 'reject', reason: 'unknown-provider' }
      }
      if (options.providerSource !== undefined && source === undefined) {
        return { kind: 'reject', reason: 'unknown-provider' }
      }
      if (!await validSelection({ providerId: input.providerId, model: input.model })) {
        return { kind: 'reject', reason: 'unknown-provider' }
      }
      let credential: SubmissionLease | undefined
      try {
        let configOverrides: Readonly<Record<string, unknown>>
        if (source === 'remote') {
          const abort = new AbortController()
          preparations.set(abort, {
            targetId: 'remote-resume',
            rendererGeneration: input.threadId,
            navigationGeneration: 0,
            threadId: input.threadId,
          })
          try {
            credential = await options.prepareRemoteProvider!(input, abort.signal)
          } finally {
            preparations.delete(abort)
          }
          if (!await validateLease(credential)) throw new Error('Remote lease unavailable')
          configOverrides = remoteConfig(input, credential)
        } else if (source === 'config') {
          credential = { serviceGeneration: 'native-config', dispose() {} }
          configOverrides = Object.freeze(await options.prepareConfiguredProvider?.(input.providerId) ?? {})
        } else {
          const managed = await options.credentials.prepare(input.providerId)
          credential = managed
          configOverrides = Object.freeze({ [`model_providers.${input.providerId}`]: nativeProviderConfig(managed) })
        }
        if (disposed) throw new Error('native submission controller was disposed')
        const token = createId()
        if (!validText(token, 256) || token.length < 16 || threadResumes.has(token)) {
          throw new Error('native thread resume token is invalid')
        }
        threadResumes.set(token, {
          token,
          threadId: input.threadId,
          serviceSource: source ?? 'managed',
          selection: { providerId: input.providerId, model: input.model },
          serviceGeneration: credential.serviceGeneration,
          credential,
        })
        return { kind: 'resume', resumeToken: token, configOverrides }
      } catch {
        if (credential !== undefined && ![...threadResumes.values()].some(resume => resume.credential === credential)) {
          await credential.dispose()
        }
        return { kind: 'reject', reason: 'provider-preparation-failed' }
      }
    },
    async validateThreadResumeWrite(input) {
      const resume = threadResumes.get(input.resumeToken)
      const current = () =>
        !disposed && threadResumes.get(input.resumeToken) === resume && !!resume
        && resume.threadId === input.threadId && resume.selection.providerId === input.providerId
        && resume.selection.model === input.model
      return current() && await validPreparedService({
        options,
        selection: resume!.selection,
        source: resume!.serviceSource,
        credential: resume!.credential,
        validateLease,
      }) && current()
    },
    async completeThreadResume(input) {
      const resume = threadResumes.get(input.resumeToken)
      if (resume === undefined || resume.threadId !== input.threadId) return false
      threadResumes.delete(resume.token)
      if (!input.succeeded || disposed) {
        await resume.credential.dispose()
        return !disposed
      }
      if (!await validateLease(resume.credential)) {
        await resume.credential.dispose()
        return false
      }
      if (input.createdThreadId !== undefined && !validText(input.createdThreadId, 512)) {
        await resume.credential.dispose()
        return false
      }
      await replaceBinding({ ...resume, threadId: input.createdThreadId ?? resume.threadId })
      return true
    },
    boundRemoteIdentity: (threadId, providerId) =>
      boundRemoteIdentity(bindings, threadId, providerId, disposed, options.providerSource),
    borrowRemoteQueueLease: input => borrowRemoteQueueBinding(bindings, input, () => disposed, options.providerSource),
    async validateRemoteBinding(input) {
      const lease = borrowRemoteQueueBinding(bindings, input, () => disposed, options.providerSource)
      return !!lease && lease.serviceFingerprint === input.serviceFingerprint && await lease.validate()
    },
    async cancel(input) {
      if (options.logicalTurns?.cancel(input.scope, input.id)) return true
      const confirmation = confirmations.get(input.id)
      if (confirmation !== undefined && sameScope(confirmation.scope, input.scope)) {
        confirmations.delete(input.id)
        return true
      }
      const operation = operations.get(input.id)
      if (operation === undefined || !sameScope(operation.scope, input.scope) || operation.state !== 'available') {
        return false
      }
      await releaseOperation(operation)
      return true
    },
    async releaseScope(scope) {
      options.logicalTurns?.releaseScope(scope)
      for (const [abort, owner] of preparations) if (sameScope(owner, scope)) abort.abort()
      const key = scopeKey(scope)
      for (const [id, confirmation] of confirmations) {
        if (confirmation.scopeKey === key) confirmations.delete(id)
      }
      await Promise.allSettled(
        [...operations.values()].filter(operation =>
          operation.scopeKey === key || (operation.boundScope !== undefined && sameScope(operation.boundScope, scope))
        ).map(releaseOperation),
      )
      let snapshot: NativeSubmissionSelectionSnapshot
      try {
        snapshot = options.selection.snapshot(scope)
      } catch {
        return
      }
      if (snapshot.pending !== undefined) {
        options.selection.clearPending({
          scope,
          expectedRevision: snapshot.revision,
          pendingGeneration: snapshot.pending.selectionGeneration,
        })
      }
    },
    releaseThread: threadId => releaseNativeThreadBinding(threadId, { preparations, bindings }),
    async dispose() {
      if (disposed) return
      disposed = true
      options.logicalTurns?.dispose()
      for (const abort of preparations.keys()) abort.abort()
      confirmations.clear()
      await Promise.allSettled([
        ...[...operations.values()].map(releaseOperation),
        ...[...threadResumes.values()].map(async resume => await resume.credential.dispose()),
        ...[...bindings.values()].map(async binding => await binding.credential.dispose()),
      ])
      threadResumes.clear()
      bindings.clear()
    },
  }
}
