import type { StartupProviderAdmission } from '../../packages/cli/src/launcher/startup-provider-admission.js'
import { vi } from 'vitest'
import {
  createNativeSubmissionController,
  type NativeProviderCredentialLease,
  type NativeSubmissionScope,
  type NativeSubmissionSelectionSnapshot,
} from '../../packages/cli/src/launcher/native-submission-controller.js'
import type { PendingNativeProviderChange } from '../../packages/cli/src/renderer/native-provider-submission-policy.js'

export const draftScope: NativeSubmissionScope = {
  targetId: 'target-a',
  rendererGeneration: 'renderer-1',
  navigationGeneration: 3,
}
export const threadScope: NativeSubmissionScope = { ...draftScope, threadId: 'thread-1' }
export const pendingDraft: PendingNativeProviderChange = {
  providerId: 'provider-b',
  model: 'model-b',
  selectionGeneration: 7,
}
export const pendingThread: PendingNativeProviderChange = { ...pendingDraft, threadId: 'thread-1' }
export const draftAction = {
  operationId: 'operation-draft',
  operationGeneration: 11,
  intent: 'ordinary-send' as const,
}
export const threadAction = { ...draftAction, operationId: 'operation-thread', threadId: 'thread-1' }
export const requestId = 'native-request-1'

export function harness(input: {
  startup?: StartupProviderAdmission
  scope?: NativeSubmissionScope
  pending?: PendingNativeProviderChange
  now?: () => number
  runtimeValid?: () => boolean
  strictSnapshots?: boolean
  captureDraftDocument?: (scope: NativeSubmissionScope) => Promise<number | undefined>
  revalidateDraftDocument?: (scope: NativeSubmissionScope, origin: number, idle: boolean) => Promise<boolean>
  readInterruptedTurn?: (scope: NativeSubmissionScope) => Promise<string | undefined>
  createdNavigation?: () => number
  prepareConfiguredProvider?: (providerId: string) => Promise<Readonly<Record<string, unknown>>>
  prepareRemoteProvider?:
    import('../../packages/cli/src/launcher/native-submission-controller.js').NativeSubmissionControllerOptions[
      'prepareRemoteProvider'
    ]
  readManagedIdentity?: (providerId: string, generation: string) => Promise<string | undefined>
  readThreadProvider?: (threadId: string) => Promise<string | undefined>
  providerSource?: (providerId: string) => 'managed' | 'config' | 'remote' | undefined
  validateSelection?: (selection: { providerId: string; model: string }) => Promise<boolean>
  resolveResumeFallbackModel?: (providerId: string) => Promise<string | undefined>
  validateImageSelection?: (selection: { providerId: string; model: string }) => Promise<boolean>
  logicalTurns?:
    import('../../packages/cli/src/launcher/native-submission-controller.js').NativeSubmissionControllerOptions[
      'logicalTurns'
    ]
  logicalMigration?:
    import('../../packages/cli/src/launcher/native-submission-controller.js').NativeSubmissionControllerOptions[
      'logicalMigration'
    ]
  enableContinuation?: boolean
} = {}) {
  const scope = input.scope ?? draftScope
  let snapshot: NativeSubmissionSelectionSnapshot = {
    revision: 4,
    effective: { providerId: 'provider-a', model: 'model-a' },
    ...(input.pending === undefined ? {} : { pending: input.pending }),
  }
  const snapshots = new Map([[JSON.stringify(scope), snapshot]])
  const disposed: string[] = []
  let leaseSequence = 0
  const prepare = vi.fn(async (providerId: string): Promise<NativeProviderCredentialLease> => {
    const id = `${providerId}-${++leaseSequence}`
    return {
      serviceGeneration: `service-${id}`,
      endpoint: { baseUrl: 'http://127.0.0.1:43127/v1', wireApi: 'responses' },
      auth: {
        scheme: 'bearer-command',
        command: '/usr/bin/node',
        args: ['/private/helper.mjs', id],
        cwd: '/private',
        timeoutMs: 5_000,
        refreshIntervalMs: 200,
      },
      dispose: () => disposed.push(id),
    }
  })
  const commitEffective = vi.fn((value: {
    scope: NativeSubmissionScope
    expectedRevision: number
    pendingGeneration: number
    selection: { providerId: string; model: string }
  }) => {
    const key = JSON.stringify(value.scope)
    const current = snapshots.get(key) ?? snapshot
    if (
      current.revision !== value.expectedRevision
      || current.pending?.selectionGeneration !== value.pendingGeneration
    ) return false
    const next = { revision: current.revision + 1, effective: value.selection }
    snapshots.set(key, next)
    if (key === JSON.stringify(scope)) snapshot = next
    return true
  })
  const clearPending = vi.fn((value: {
    scope: NativeSubmissionScope
    expectedRevision: number
    pendingGeneration: number
  }) => {
    const key = JSON.stringify(value.scope)
    const current = snapshots.get(key) ?? snapshot
    if (
      current.revision !== value.expectedRevision
      || current.pending?.selectionGeneration !== value.pendingGeneration
    ) return false
    const next = { revision: current.revision + 1, effective: current.effective }
    snapshots.set(key, next)
    if (key === JSON.stringify(scope)) snapshot = next
    return true
  })
  const switchThread = vi.fn(async () => undefined)
  const runtimeRevalidate = vi.fn(async () => input.runtimeValid?.() ?? true)
  let id = 0
  const controller = createNativeSubmissionController({
    ...(input.startup === undefined ? {} : { startup: input.startup }),
    ...(input.logicalTurns === undefined ? {} : { logicalTurns: input.logicalTurns }),
    ...(input.logicalMigration === undefined ? {} : { logicalMigration: input.logicalMigration }),
    selection: {
      adoptCreated: (source, target, revision, selected) => {
        const prior = snapshots.get(JSON.stringify(source))
        if (
          source.threadId !== undefined || !target.threadId || !prior || prior.revision !== revision
          || prior.effective.providerId !== selected.providerId || prior.effective.model !== selected.model
        ) return false
        snapshots.set(JSON.stringify(target), prior)
        snapshots.delete(JSON.stringify(source))
        return true
      },
      adoptScope: (source, target) => {
        const current = snapshots.get(JSON.stringify(source))
        if (!current) return false
        snapshots.set(JSON.stringify(target), current)
        return true
      },
      snapshot: requested => {
        const found = snapshots.get(JSON.stringify(requested))
        if (found) return found
        if (input.strictSnapshots) throw new Error('Missing exact selection scope')
        return snapshot
      },
      commitEffective,
      clearPending,
      ...(input.enableContinuation ? { commitContinuation: () => true } : {}),
    },
    credentials: { prepare },
    runtime: {
      revalidate: runtimeRevalidate,
      ...(input.captureDraftDocument === undefined ? {} : { captureDraftDocument: input.captureDraftDocument }),
      ...(input.revalidateDraftDocument === undefined
        ? {}
        : { revalidateDraftDocument: input.revalidateDraftDocument }),
      ...(input.readInterruptedTurn ? { readInterruptedTurn: input.readInterruptedTurn } : {}),
      ...(input.enableContinuation ? { revalidateContinuation: async () => true } : {}),
      resolveCreatedScope: async (draft, threadId) => ({
        ...draft,
        threadId,
        navigationGeneration: input.createdNavigation?.() ?? draft.navigationGeneration,
      }),
    },
    existingThread: { switch: switchThread },
    ...(input.prepareRemoteProvider === undefined ? {} : { prepareRemoteProvider: input.prepareRemoteProvider }),
    ...(input.prepareConfiguredProvider === undefined
      ? {}
      : { prepareConfiguredProvider: input.prepareConfiguredProvider }),
    ...(input.providerSource === undefined ? {} : { providerSource: input.providerSource }),
    ...(input.readThreadProvider === undefined ? {} : { readThreadProvider: input.readThreadProvider }),
    ...(input.readManagedIdentity === undefined
      ? {}
      : { readManagedIdentity: input.readManagedIdentity }),
    ...(input.validateSelection === undefined ? {} : { validateSelection: input.validateSelection }),
    ...(input.resolveResumeFallbackModel === undefined
      ? {}
      : { resolveResumeFallbackModel: input.resolveResumeFallbackModel }),
    ...(input.validateImageSelection === undefined ? {} : { validateImageSelection: input.validateImageSelection }),
    operationTtlMs: 100,
    now: input.now,
    createId: () => `opaque-operation-${String(++id).padStart(4, '0')}`,
  })
  return {
    controller,
    disposed,
    prepare,
    commitEffective,
    clearPending,
    switchThread,
    runtimeRevalidate,
    setSnapshot(next: NativeSubmissionSelectionSnapshot, requested = scope) {
      snapshots.set(JSON.stringify(requested), next)
      if (JSON.stringify(requested) === JSON.stringify(scope)) snapshot = next
    },
  }
}
