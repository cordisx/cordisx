import { createHmac, timingSafeEqual } from 'node:crypto'
import type {
  CordisXPlatformDiagnosticCode,
  CordisXPlatformResult,
  CordisXSessionState,
} from '../platform-contracts.js'
import {
  canonicalContinuationCategories,
  canonicalContinuationOmissions,
  CORDISX_PLATFORM_CONTINUATION_DISCLOSURE_CONTRACT_V1,
  CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
  type CordisXContinuationHistoryCategoryV1,
  type CordisXPlatformContinuationDestinationInfoV1,
  type CordisXPlatformContinuationDisclosureV1,
  type CordisXPlatformContinuationModelRefV1,
  type CordisXPlatformContinuationModeV1,
  type CordisXPlatformContinuationOmissionV1,
  type CordisXPlatformContinuationRequestV1,
  type CordisXPlatformContinuationResultV1,
  type CordisXPlatformContinuationSessionRefV1,
  type PlatformContinuationSettingsV1,
  validPlatformContinuationPreviewRequest,
  validPlatformContinuationReconcileInput,
  validPlatformContinuationRequest,
} from '../platform-continuation.js'
import { type PlatformContinuationNativeTurn, summarizeNativeTurns } from './platform-continuation-history.js'
import {
  type PlatformContinuationOperationRecord,
  type PlatformContinuationRelationRecord,
  platformContinuationSessionKey,
  type PlatformContinuationStore,
  type PlatformContinuationStoreState,
  samePlatformContinuationSession,
} from './platform-continuation-store.js'

/** Host-derived requester identity; never parsed from client payload fields. */
export interface PlatformContinuationHostActor {
  readonly actorKey: string
  readonly pluginId: string
  readonly profileId: string
}

export interface PlatformContinuationInspectedSource {
  readonly status: CordisXSessionState
  readonly isChannelOwned: boolean
  readonly hasActiveOrUncertainWork: boolean
  readonly cwd: string
  readonly configFingerprint: string
  readonly sourceVersion: string
  readonly turns: readonly PlatformContinuationNativeTurn[]
  readonly extraOmissions?: readonly CordisXPlatformContinuationOmissionV1[]
  readonly authorizedHistoryCategories?: readonly CordisXContinuationHistoryCategoryV1[]
  readonly supportsFork: boolean
  readonly modelId?: string
}

export interface PlatformContinuationResolvedTarget {
  readonly destination: CordisXPlatformContinuationDestinationInfoV1
  readonly supported: boolean
  readonly unsupportedCode?: string
  readonly preservesConfiguration: boolean
  readonly permissionRevision: string
  readonly targetConfigFingerprint: string
  readonly reasoningEffort?: string
  readonly authorizedHistoryCategories?: readonly CordisXContinuationHistoryCategoryV1[]
}

export type PlatformContinuationCreateOutcome =
  | { readonly state: 'created'; readonly destination: CordisXPlatformContinuationSessionRefV1 }
  | { readonly state: 'rejected'; readonly code: string }

export type PlatformContinuationConfirmOutcome = 'confirmed' | 'unconfirmed' | 'uncertain'

export interface PlatformContinuationBackend {
  readonly store: PlatformContinuationStore
  readonly now?: () => string
  readonly unverifiedSourceMessage?: (source: CordisXPlatformContinuationSessionRefV1) => string | undefined
  inspectSource(
    actor: PlatformContinuationHostActor,
    source: CordisXPlatformContinuationSessionRefV1,
  ): Promise<PlatformContinuationInspectedSource | undefined>
  resolveTarget(
    actor: PlatformContinuationHostActor,
    target: CordisXPlatformContinuationModelRefV1,
    source: PlatformContinuationInspectedSource,
    mode: CordisXPlatformContinuationModeV1,
    settings?: PlatformContinuationSettingsV1,
  ): Promise<PlatformContinuationResolvedTarget | undefined>
  createDestination(input: {
    readonly actor: PlatformContinuationHostActor
    readonly request: CordisXPlatformContinuationRequestV1
    readonly source: PlatformContinuationInspectedSource
    readonly target: PlatformContinuationResolvedTarget
    readonly logicalConversationId: string
    readonly expectedRevision: number
    readonly historyCategories?: readonly [
      CordisXContinuationHistoryCategoryV1,
      ...CordisXContinuationHistoryCategoryV1[],
    ]
  }): Promise<PlatformContinuationCreateOutcome>
  confirmDestination(input: {
    readonly actor: PlatformContinuationHostActor
    readonly request: CordisXPlatformContinuationRequestV1
    readonly source: PlatformContinuationInspectedSource
    readonly target: PlatformContinuationResolvedTarget
    readonly destination: CordisXPlatformContinuationSessionRefV1
  }): Promise<PlatformContinuationConfirmOutcome>
  inspectKnownDestinationReadOnly?(input: {
    readonly actor: PlatformContinuationHostActor
    readonly source: CordisXPlatformContinuationSessionRefV1
    readonly target: CordisXPlatformContinuationModelRefV1
    readonly destination: CordisXPlatformContinuationSessionRefV1
  }): Promise<boolean>
}

interface PreparedCandidate {
  readonly disclosure: CordisXPlatformContinuationDisclosureV1
  readonly inspectedSource: PlatformContinuationInspectedSource
  readonly resolvedTarget: PlatformContinuationResolvedTarget
  readonly logicalConversationId: string
  readonly expectedRevision: number
}

type PreflightOutcome =
  | { readonly ok: true; readonly candidate: PreparedCandidate }
  | {
    readonly ok: false
    readonly diagnosticCode: CordisXPlatformDiagnosticCode
    readonly rejectionCode: string
    readonly message: string
  }

function validActor(actor: PlatformContinuationHostActor | undefined): actor is PlatformContinuationHostActor {
  return Boolean(
    actor
      && typeof actor.actorKey === 'string' && actor.actorKey.trim().length > 0
      && typeof actor.pluginId === 'string' && actor.pluginId.trim().length > 0
      && typeof actor.profileId === 'string' && actor.profileId.trim().length > 0,
  )
}

function actorIdentity(actor: PlatformContinuationHostActor): string {
  return JSON.stringify([actor.actorKey, actor.pluginId, actor.profileId])
}

function fail<Value>(code: CordisXPlatformDiagnosticCode, message: string): CordisXPlatformResult<Value> {
  return { ok: false, error: { code, message } }
}

function rejectedResult(operationId: string, code: string): CordisXPlatformContinuationResultV1 {
  return {
    contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
    state: 'rejected',
    operationId,
    code,
  }
}

function appliedResult(
  operationId: string,
  destination: CordisXPlatformContinuationSessionRefV1,
  requestedEffort?: string,
): CordisXPlatformContinuationResultV1 {
  return {
    contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
    state: 'applied',
    operationId,
    destination,
    ...(requestedEffort ? { settingsStatus: 'applied' as const } : {}),
  }
}

function unknownResult(
  operationId: string,
  destination?: CordisXPlatformContinuationSessionRefV1,
): CordisXPlatformContinuationResultV1 {
  return {
    contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
    state: 'unknown',
    operationId,
    ...(destination ? { destination } : {}),
  }
}

function pendingResult(operationId: string): CordisXPlatformContinuationResultV1 {
  return {
    contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
    state: 'pending',
    operationId,
  }
}

function operationToResult(operation: PlatformContinuationOperationRecord): CordisXPlatformContinuationResultV1 {
  switch (operation.state) {
    case 'creating':
      return pendingResult(operation.operationId)
    case 'applied':
      return operation.destination
        ? appliedResult(operation.operationId, operation.destination, operation.requestedEffort)
        : unknownResult(operation.operationId)
    case 'rejected':
      return rejectedResult(operation.operationId, operation.code ?? 'CONTINUATION_REJECTED')
    case 'unknown':
      return unknownResult(operation.operationId, operation.destination)
  }
}

function timingSafeHexEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  return timingSafeEqual(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

function computeRequestFingerprint(request: CordisXPlatformContinuationRequestV1): string {
  return JSON.stringify(request)
}

function computeDisclosureDigest(input: {
  readonly secret: string
  readonly actor: PlatformContinuationHostActor
  readonly body: Omit<CordisXPlatformContinuationDisclosureV1, 'disclosureDigest'>
  readonly sourceVersion: string
  readonly sourceConfigFingerprint: string
  readonly targetConfigFingerprint: string
  readonly permissionRevision: string
}): string {
  return createHmac('sha256', input.secret)
    .update(JSON.stringify([
      {
        actorKey: input.actor.actorKey,
        pluginId: input.actor.pluginId,
        profileId: input.actor.profileId,
      },
      input.body,
      input.sourceVersion,
      input.sourceConfigFingerprint,
      input.targetConfigFingerprint,
      input.permissionRevision,
    ]))
    .digest('hex')
}

function validSessionRef(
  value: CordisXPlatformContinuationSessionRefV1 | undefined,
): value is CordisXPlatformContinuationSessionRefV1 {
  return Boolean(
    value
      && typeof value.providerId === 'string' && value.providerId.trim().length > 0
      && typeof value.remoteSessionId === 'string' && value.remoteSessionId.trim().length > 0,
  )
}

/**
 * Host-side orchestration for Platform conversation continuation v1 (`preview`, `start`, `reconcile`).
 * Enforces Host-derived actor binding, Channel exclusion, busy/uncertain fencing, HMAC disclosure
 * verification, durable single-use `operationId` intents, readback confirmation, and fail-closed
 * `unknown` handling without automatic retry.
 */
export class PlatformContinuationController {
  private readonly now: () => string

  constructor(private readonly backend: PlatformContinuationBackend) {
    this.now = backend.now ?? (() => new Date().toISOString())
  }

  async preview(
    actor: PlatformContinuationHostActor,
    rawInput: unknown,
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationDisclosureV1>> {
    if (!validActor(actor)) {
      return fail('permission-denied', 'Host-derived continuation actor is unavailable.')
    }
    if (!validPlatformContinuationPreviewRequest(rawInput)) {
      return fail('invalid-request', 'Continuation preview request failed schema validation.')
    }
    const state = await this.backend.store.load()
    const outcome = await this.evaluateCandidate(
      state,
      actor,
      rawInput.source,
      rawInput.target,
      rawInput.mode,
      rawInput.settings,
    )
    if (!outcome.ok) {
      return fail(outcome.diagnosticCode, outcome.message)
    }
    return { ok: true, value: outcome.candidate.disclosure }
  }

  async start(
    actor: PlatformContinuationHostActor,
    rawInput: unknown,
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>> {
    if (!validActor(actor)) {
      return fail('permission-denied', 'Host-derived continuation actor is unavailable.')
    }
    if (!validPlatformContinuationRequest(rawInput)) {
      return fail('invalid-request', 'Continuation start request failed schema validation.')
    }

    const request = rawInput
    const fingerprint = computeRequestFingerprint(request)

    // Phase 1: Under exclusive lock, check idempotency/conflict, verify live HMAC disclosure,
    // verify fencing invariants, and durably persist the single-use `creating` intent BEFORE any
    // native effect occurs.
    const prepared = await this.backend.store.runExclusive(async (): Promise<
      | { readonly kind: 'immediate'; readonly result: CordisXPlatformContinuationResultV1 }
      | {
        readonly kind: 'execute'
        readonly state: PlatformContinuationStoreState
        readonly candidate: PreparedCandidate
        readonly authorizedCategories?: readonly [
          CordisXContinuationHistoryCategoryV1,
          ...CordisXContinuationHistoryCategoryV1[],
        ]
      }
    > => {
      const state = await this.backend.store.load()
      const existing = state.operations[request.operationId]
      if (existing) {
        if (existing.actor !== actorIdentity(actor) || existing.requestFingerprint !== fingerprint) {
          return { kind: 'immediate', result: rejectedResult(request.operationId, 'OPERATION_ID_CONFLICT') }
        }
        return { kind: 'immediate', result: operationToResult(existing) }
      }

      const preflight = await this.evaluateCandidate(
        state,
        actor,
        request.source,
        request.target,
        request.mode,
        request.settings,
      )
      if (!preflight.ok) {
        return {
          kind: 'immediate',
          result: rejectedResult(request.operationId, preflight.rejectionCode),
        }
      }

      const candidate = preflight.candidate
      if (!timingSafeHexEqual(candidate.disclosure.disclosureDigest, request.disclosureDigest)) {
        return {
          kind: 'immediate',
          result: rejectedResult(request.operationId, 'DISCLOSURE_STALE'),
        }
      }
      if (candidate.disclosure.mode !== request.mode) {
        return {
          kind: 'immediate',
          result: rejectedResult(request.operationId, 'DISCLOSURE_MODE_MISMATCH'),
        }
      }

      let requestedCategories:
        | readonly [CordisXContinuationHistoryCategoryV1, ...CordisXContinuationHistoryCategoryV1[]]
        | undefined
      if (request.mode === 'linked') {
        if (candidate.disclosure.mode !== 'linked') {
          return {
            kind: 'immediate',
            result: rejectedResult(request.operationId, 'DISCLOSURE_MODE_MISMATCH'),
          }
        }
        const allowed = new Set(candidate.disclosure.historyCategories)
        if (request.historyCategories.some((category) => !allowed.has(category))) {
          return {
            kind: 'immediate',
            result: rejectedResult(request.operationId, 'HISTORY_CATEGORY_NOT_AUTHORIZED'),
          }
        }
        requestedCategories = canonicalContinuationCategories(request.historyCategories)
        if (!requestedCategories) {
          return {
            kind: 'immediate',
            result: rejectedResult(request.operationId, 'HISTORY_CATEGORY_NOT_AUTHORIZED'),
          }
        }
      }

      const operationRecord: PlatformContinuationOperationRecord = {
        operationId: request.operationId,
        actor: actorIdentity(actor),
        requestFingerprint: fingerprint,
        ...(request.settings ? { requestedEffort: request.settings.reasoningEffort } : {}),
        source: request.source,
        target: request.target,
        mode: request.mode,
        ...(requestedCategories ? { historyCategories: requestedCategories } : {}),
        disclosureDigest: request.disclosureDigest,
        logicalConversationId: candidate.logicalConversationId,
        expectedRevision: candidate.expectedRevision,
        sourceVersion: candidate.inspectedSource.sourceVersion,
        sourceConfigFingerprint: candidate.inspectedSource.configFingerprint,
        state: 'creating',
        updatedAt: this.now(),
      }
      const nextState: PlatformContinuationStoreState = {
        ...state,
        operations: {
          ...state.operations,
          [request.operationId]: operationRecord,
        },
      }
      await this.backend.store.save(nextState)
      return {
        kind: 'execute',
        state: nextState,
        candidate,
        ...(requestedCategories ? { authorizedCategories: requestedCategories } : {}),
      }
    })

    if (prepared.kind === 'immediate') {
      return { ok: true, value: prepared.result }
    }

    // Phase 2: Recheck authority before the single native creation attempt.
    const { candidate, authorizedCategories } = prepared

    const secondPreflight = await this.verifyLivePreflightStillValid(actor, request, candidate)
    if (!secondPreflight.ok) {
      await this.recordTerminalOperation(request.operationId, {
        state: 'rejected',
        code: secondPreflight.rejectionCode,
      })
      return { ok: true, value: rejectedResult(request.operationId, secondPreflight.rejectionCode) }
    }

    let createOutcome: PlatformContinuationCreateOutcome
    try {
      createOutcome = await this.backend.createDestination({
        actor,
        request,
        source: candidate.inspectedSource,
        target: candidate.resolvedTarget,
        logicalConversationId: candidate.logicalConversationId,
        expectedRevision: candidate.expectedRevision,
        ...(authorizedCategories ? { historyCategories: authorizedCategories } : {}),
      })
    } catch {
      await this.recordTerminalOperation(request.operationId, { state: 'unknown' })
      return { ok: true, value: unknownResult(request.operationId) }
    }

    if (createOutcome.state === 'rejected') {
      const code = typeof createOutcome.code === 'string' && createOutcome.code.trim().length > 0
        ? createOutcome.code
        : 'CONTINUATION_REJECTED'
      await this.recordTerminalOperation(request.operationId, { state: 'rejected', code })
      return { ok: true, value: rejectedResult(request.operationId, code) }
    }

    if (
      createOutcome.state !== 'created'
      || !validSessionRef(createOutcome.destination)
      || createOutcome.destination.providerId !== request.target.providerId
      || samePlatformContinuationSession(createOutcome.destination, request.source)
    ) {
      await this.recordTerminalOperation(request.operationId, { state: 'unknown' })
      return { ok: true, value: unknownResult(request.operationId) }
    }

    const createdDestination = createOutcome.destination
    let confirmed: PlatformContinuationConfirmOutcome
    try {
      confirmed = await this.backend.confirmDestination({
        actor,
        request,
        source: candidate.inspectedSource,
        target: candidate.resolvedTarget,
        destination: createdDestination,
      })
    } catch {
      await this.recordTerminalOperation(request.operationId, { state: 'unknown' })
      return { ok: true, value: unknownResult(request.operationId) }
    }

    if (confirmed !== 'confirmed') {
      await this.recordTerminalOperation(request.operationId, { state: 'unknown' })
      return { ok: true, value: unknownResult(request.operationId) }
    }

    // Phase 3: Atomically verify revision/source hasn't drifted while creating, and commit
    // relation + revision + applied intent in one store save.
    const committed = await this.backend.store.runExclusive(async (): Promise<CordisXPlatformContinuationResultV1> => {
      const currentState = await this.backend.store.load()
      const currentOp = currentState.operations[request.operationId]
      if (!currentOp || currentOp.state !== 'creating') {
        return currentOp ? operationToResult(currentOp) : unknownResult(request.operationId, createdDestination)
      }

      const currentLogical = this.backend.store.logicalConversationFor(currentState, request.source)
      if (
        currentLogical.logicalConversationId !== candidate.logicalConversationId
        || currentLogical.expectedRevision !== candidate.expectedRevision
      ) {
        const driftedOp: PlatformContinuationOperationRecord = {
          ...currentOp,
          state: 'unknown',
          destination: createdDestination,
          updatedAt: this.now(),
        }
        await this.backend.store.save({
          ...currentState,
          operations: { ...currentState.operations, [request.operationId]: driftedOp },
        })
        return unknownResult(request.operationId, createdDestination)
      }

      const thirdPreflight = await this.verifyLivePreflightStillValid(actor, request, candidate)
      if (!thirdPreflight.ok) {
        const driftedOp: PlatformContinuationOperationRecord = {
          ...currentOp,
          state: 'unknown',
          destination: createdDestination,
          updatedAt: this.now(),
        }
        await this.backend.store.save({
          ...currentState,
          operations: { ...currentState.operations, [request.operationId]: driftedOp },
        })
        return unknownResult(request.operationId, createdDestination)
      }

      const nextRevision = candidate.expectedRevision + 1
      const relation: PlatformContinuationRelationRecord = {
        operationId: request.operationId,
        logicalConversationId: candidate.logicalConversationId,
        revision: nextRevision,
        mode: request.mode,
        source: request.source,
        destination: createdDestination,
        ...(authorizedCategories ? { historyCategories: authorizedCategories } : {}),
        sourceVersion: candidate.inspectedSource.sourceVersion,
        actor: actorIdentity(actor),
        createdAt: this.now(),
      }
      const appliedOp: PlatformContinuationOperationRecord = {
        ...currentOp,
        state: 'applied',
        destination: createdDestination,
        updatedAt: this.now(),
      }
      await this.backend.store.save({
        ...currentState,
        revisions: {
          ...currentState.revisions,
          [candidate.logicalConversationId]: nextRevision,
        },
        relations: {
          ...currentState.relations,
          [platformContinuationSessionKey(createdDestination)]: relation,
        },
        operations: {
          ...currentState.operations,
          [request.operationId]: appliedOp,
        },
      })
      return appliedResult(request.operationId, createdDestination, request.settings?.reasoningEffort)
    })

    return { ok: true, value: committed }
  }

  async reconcile(
    actor: PlatformContinuationHostActor,
    rawInput: unknown,
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>> {
    if (!validActor(actor)) {
      return fail('permission-denied', 'Host-derived continuation actor is unavailable.')
    }
    if (!validPlatformContinuationReconcileInput(rawInput)) {
      return fail('invalid-request', 'Continuation reconcile request failed schema validation.')
    }

    const state = await this.backend.store.load()
    const record = state.operations[rawInput.operationId]
    if (!record || record.actor !== actorIdentity(actor)) {
      return {
        ok: true,
        // The signed start can still be in transit or waiting for its durable reservation.
        // A missing receipt and another principal's receipt must disclose the same result.
        value: unknownResult(rawInput.operationId),
      }
    }

    if (record.state !== 'unknown' || !record.destination) {
      return { ok: true, value: operationToResult(record) }
    }

    // Read-only verification only: an unknown outcome NEVER retries or auto-promotes to applied.
    if (this.backend.inspectKnownDestinationReadOnly) {
      try {
        const verified = await this.backend.inspectKnownDestinationReadOnly({
          actor,
          source: record.source,
          target: record.target,
          destination: record.destination,
        })
        if (!verified) {
          return { ok: true, value: unknownResult(record.operationId) }
        }
      } catch {
        return { ok: true, value: unknownResult(record.operationId) }
      }
    }

    return { ok: true, value: unknownResult(record.operationId, record.destination) }
  }

  private async evaluateCandidate(
    state: PlatformContinuationStoreState,
    actor: PlatformContinuationHostActor,
    sourceRef: CordisXPlatformContinuationSessionRefV1,
    targetRef: CordisXPlatformContinuationModelRefV1,
    mode: CordisXPlatformContinuationModeV1,
    settings?: PlatformContinuationSettingsV1,
    ignoreOperationId?: string,
  ): Promise<PreflightOutcome> {
    if (this.backend.store.hasInFlightOrUncertainForSource(state, sourceRef, ignoreOperationId)) {
      return {
        ok: false,
        diagnosticCode: 'adapter-read-only',
        rejectionCode: 'CONCURRENT_CONTINUATION_ACTIVE',
        message: 'Source session has an active or unresolved continuation operation.',
      }
    }

    const inspected = await this.backend.inspectSource(actor, sourceRef)
    if (!inspected) {
      const unverified = this.backend.unverifiedSourceMessage?.(sourceRef)
      return {
        ok: false,
        diagnosticCode: unverified ? 'adapter-unavailable' : 'task-not-found',
        rejectionCode: unverified ? 'SOURCE_CONTINUATION_UNAVAILABLE' : 'SOURCE_NOT_FOUND',
        message: unverified ?? 'Source conversation could not be found.',
      }
    }
    if (inspected.isChannelOwned) {
      return {
        ok: false,
        diagnosticCode: 'adapter-read-only',
        rejectionCode: 'CHANNEL_SOURCE_FORBIDDEN',
        message: 'Channel-owned sessions cannot be continued through Platform continuation.',
      }
    }
    if (inspected.status !== 'active') {
      return {
        ok: false,
        diagnosticCode: 'adapter-read-only',
        rejectionCode: 'SOURCE_NOT_ACTIVE',
        message: 'Source conversation must be active before continuation.',
      }
    }
    if (inspected.hasActiveOrUncertainWork) {
      return {
        ok: false,
        diagnosticCode: 'adapter-read-only',
        rejectionCode: 'SOURCE_BUSY_OR_UNCERTAIN',
        message: 'Source conversation has active or uncertain work.',
      }
    }
    if (!inspected.cwd || !inspected.cwd.trim() || !inspected.configFingerprint || !inspected.sourceVersion) {
      return {
        ok: false,
        diagnosticCode: 'adapter-unavailable',
        rejectionCode: 'SOURCE_CONFIGURATION_UNAVAILABLE',
        message: 'Source work directory or execution configuration could not be verified.',
      }
    }

    const resolvedTarget = await this.backend.resolveTarget(actor, targetRef, inspected, mode, settings)
    if (!resolvedTarget) {
      return {
        ok: false,
        diagnosticCode: 'invalid-model',
        rejectionCode: 'TARGET_MODEL_UNAVAILABLE',
        message: 'Target provider or model is unavailable.',
      }
    }
    if (
      settings && (resolvedTarget.supported || resolvedTarget.unsupportedCode === 'CONTINUATION_EFFORT_UNAVAILABLE')
      && resolvedTarget.reasoningEffort !== settings.reasoningEffort
    ) {
      return {
        ok: false,
        diagnosticCode: 'invalid-request',
        rejectionCode: 'CONTINUATION_EFFORT_UNAVAILABLE',
        message: 'The target cannot confirm the selected reasoning effort.',
      }
    }
    if (!resolvedTarget.supported) {
      return {
        ok: false,
        diagnosticCode: 'adapter-unavailable',
        rejectionCode: resolvedTarget.unsupportedCode ?? 'CONTINUATION_UNSUPPORTED',
        message: 'Requested continuation mode is not supported for this source and target.',
      }
    }
    if (!resolvedTarget.preservesConfiguration) {
      return {
        ok: false,
        diagnosticCode: 'permission-scope-denied',
        rejectionCode: 'CONFIGURATION_ESCALATION_FORBIDDEN',
        message: 'Target configuration cannot preserve source execution and permission settings without escalation.',
      }
    }

    // Verify linked upstream integrity before promising continued ancestry.
    const chain = this.backend.store.linkedHistoryChainFor(state, sourceRef)
    for (const hop of chain) {
      const ancestor = await this.backend.inspectSource(actor, hop.source)
      if (!ancestor || ancestor.isChannelOwned || ancestor.sourceVersion !== hop.relation.sourceVersion) {
        return {
          ok: false,
          diagnosticCode: 'adapter-read-only',
          rejectionCode: 'ANCESTOR_HISTORY_DRIFT',
          message: 'Upstream linked continuation history is no longer intact.',
        }
      }
    }

    const logical = this.backend.store.logicalConversationFor(state, sourceRef)

    if (mode === 'fork') {
      if (!inspected.supportsFork) {
        return {
          ok: false,
          diagnosticCode: 'adapter-unavailable',
          rejectionCode: 'FORK_UNSUPPORTED',
          message: 'Native fork continuation with inherited history is not supported for this source.',
        }
      }
      const summary = summarizeNativeTurns(inspected.turns, {
        ...(inspected.authorizedHistoryCategories
          ? { authorizedCategories: inspected.authorizedHistoryCategories }
          : {}),
        ...(inspected.extraOmissions ? { extraOmissions: inspected.extraOmissions } : {}),
      })
      const body = {
        contract: CORDISX_PLATFORM_CONTINUATION_DISCLOSURE_CONTRACT_V1,
        source: sourceRef,
        target: targetRef,
        destination: resolvedTarget.destination,
        ...(settings ? { settings } : {}),
        logicalConversationId: logical.logicalConversationId,
        expectedRevision: logical.expectedRevision,
        mode: 'fork' as const,
        inheritsHistory: true as const,
        omitted: summary.omitted,
        handoff: 'none' as const,
        targetProviderMayReceive: true as const,
      } as const
      const disclosureDigest = computeDisclosureDigest({
        secret: state.secret,
        actor,
        body,
        sourceVersion: inspected.sourceVersion,
        sourceConfigFingerprint: inspected.configFingerprint,
        targetConfigFingerprint: resolvedTarget.targetConfigFingerprint,
        permissionRevision: resolvedTarget.permissionRevision,
      })
      return {
        ok: true,
        candidate: {
          disclosure: { ...body, disclosureDigest },
          inspectedSource: inspected,
          resolvedTarget,
          logicalConversationId: logical.logicalConversationId,
          expectedRevision: logical.expectedRevision,
        },
      }
    }

    // Linked mode: never advertise or start an empty continuation without real authorized history.
    const effectiveAuthorizedCategories = (() => {
      const src = inspected.authorizedHistoryCategories
      const dst = resolvedTarget.authorizedHistoryCategories
      if (!src) return dst
      if (!dst) return src
      const dstSet = new Set(dst)
      return src.filter((category) => dstSet.has(category))
    })()
    const summary = summarizeNativeTurns(inspected.turns, {
      ...(effectiveAuthorizedCategories
        ? { authorizedCategories: effectiveAuthorizedCategories }
        : {}),
      ...(inspected.extraOmissions ? { extraOmissions: inspected.extraOmissions } : {}),
    })
    const authorized = effectiveAuthorizedCategories
      ? new Set(effectiveAuthorizedCategories)
      : undefined
    const mergedCategories = new Set<CordisXContinuationHistoryCategoryV1>(summary.categories ?? [])
    const omissions = new Set<CordisXPlatformContinuationOmissionV1>(summary.omitted)
    for (const hop of chain) {
      for (const category of hop.historyCategories) {
        if (authorized && !authorized.has(category)) {
          omissions.add('not-authorized')
        } else {
          mergedCategories.add(category)
        }
      }
    }
    const historyCategories = canonicalContinuationCategories([...mergedCategories])
    if (!historyCategories) {
      return {
        ok: false,
        diagnosticCode: 'adapter-read-only',
        rejectionCode: 'CONTINUATION_HISTORY_EMPTY',
        message: 'Source conversation has no authorized shareable history for linked continuation.',
      }
    }

    const body = {
      contract: CORDISX_PLATFORM_CONTINUATION_DISCLOSURE_CONTRACT_V1,
      source: sourceRef,
      target: targetRef,
      destination: resolvedTarget.destination,
      ...(settings ? { settings } : {}),
      logicalConversationId: logical.logicalConversationId,
      expectedRevision: logical.expectedRevision,
      mode: 'linked' as const,
      historyCategories,
      omitted: canonicalContinuationOmissions(omissions),
      handoff: 'none' as const,
      targetProviderMayReceive: true as const,
    } as const
    const disclosureDigest = computeDisclosureDigest({
      secret: state.secret,
      actor,
      body,
      sourceVersion: inspected.sourceVersion,
      sourceConfigFingerprint: inspected.configFingerprint,
      targetConfigFingerprint: resolvedTarget.targetConfigFingerprint,
      permissionRevision: resolvedTarget.permissionRevision,
    })

    return {
      ok: true,
      candidate: {
        disclosure: { ...body, disclosureDigest },
        inspectedSource: inspected,
        resolvedTarget,
        logicalConversationId: logical.logicalConversationId,
        expectedRevision: logical.expectedRevision,
      },
    }
  }

  private async verifyLivePreflightStillValid(
    actor: PlatformContinuationHostActor,
    request: CordisXPlatformContinuationRequestV1,
    baseline: PreparedCandidate,
  ): Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly rejectionCode: string }
  > {
    const state = await this.backend.store.load()
    const current = await this.evaluateCandidate(
      state,
      actor,
      request.source,
      request.target,
      request.mode,
      request.settings,
      request.operationId,
    )
    if (!current.ok) {
      return { ok: false, rejectionCode: current.rejectionCode }
    }
    if (current.candidate.disclosure.disclosureDigest !== baseline.disclosure.disclosureDigest) {
      return { ok: false, rejectionCode: 'DISCLOSURE_STALE' }
    }
    return { ok: true }
  }

  private async recordTerminalOperation(
    operationId: string,
    update: { readonly state: 'rejected'; readonly code: string } | { readonly state: 'unknown' },
  ): Promise<void> {
    await this.backend.store.runExclusive(async () => {
      const state = await this.backend.store.load()
      const current = state.operations[operationId]
      if (!current || current.state !== 'creating') return
      const next: PlatformContinuationOperationRecord = update.state === 'rejected'
        ? { ...current, state: 'rejected', code: update.code, updatedAt: this.now() }
        : { ...current, state: 'unknown', updatedAt: this.now() }
      await this.backend.store.save({
        ...state,
        operations: {
          ...state.operations,
          [operationId]: next,
        },
      })
    })
  }
}
