import { observeDelegatedTarget } from './delegated-send-diagnostics.js'
import { NativeExactTurnControl } from './native-turn-interrupt.js'
import { codexTurn } from './agent-bridge-codex-history.js'
import type { NativeBridgeMethod } from './native-submission-control-server.js'
import { SessionOperationLedger } from './session-operation-ledger.js'
import { sessionOperationStorage } from './session-operation-store.js'
import { formatMessageEnvelope, sanitizeEnvelopeHeaderText } from './message-envelope.js'

type Native = { nativeRequest(method: NativeBridgeMethod, params: Readonly<Record<string, unknown>>): Promise<unknown> }
type Action = 'steer' | 'interrupt'
type EffectCheck = () => Promise<boolean>
type Result = Readonly<Record<string, unknown>>
type Guard = (operation: string, args: Record<string, unknown>, metadata?: unknown) => Promise<unknown | undefined>

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const identifier = (value: unknown, max = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0\r\n]/u.test(value)
const operationId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/u.test(value)
const runtimes = ['codex', 'claude', 'agy', 'dsh'] as const
const active = (status: unknown): boolean => status === 'inProgress' || status === 'running'

/** A launch-scoped, exact-turn capability. It never resumes a target or falls back to a new turn. */
export class SessionTurnControl {
  private readonly operations: SessionOperationLedger
  private readonly interrupt: NativeExactTurnControl

  constructor(
    private readonly native: Native,
    pause?: () => Promise<void>,
    attempts?: number,
    private readonly observedTurn?: (
      threadId: string,
      turnId?: string,
    ) => { turnId: string; status: string } | undefined,
    storage?: { root: string; namespace: string },
  ) {
    this.operations = new SessionOperationLedger(storage)
    this.interrupt = new NativeExactTurnControl(native, pause, attempts, observedTurn)
  }

  async status(input: unknown): Promise<Result> {
    const args = object(input)
    if (
      !args || Object.keys(args).some(key => !['runtime', 'sessionId', 'turnId'].includes(key))
      || !runtimes.includes(args.runtime as typeof runtimes[number]) || !identifier(args.sessionId)
      || (args.turnId !== undefined && !identifier(args.turnId))
    ) return { status: 'rejected', reason: 'invalid-session-turn-request' }
    if (args.runtime !== 'codex') return { status: 'unavailable', reason: 'runtime-turn-control-unavailable' }
    try {
      const read = object(
        await this.native.nativeRequest('thread/read', {
          threadId: args.sessionId,
          includeTurns: false,
        }),
      )
      const thread = object(read?.thread)
      const state = object(thread?.status)?.type
      if (thread?.id !== args.sessionId) return { status: 'unavailable', reason: 'session-state-unavailable' }
      observeDelegatedTarget(args.sessionId, thread.modelProvider)
      if (typeof args.turnId === 'string') {
        const turn = await codexTurn(this.native, args.sessionId, args.turnId).catch(() => undefined)
        if (turn?.id !== args.turnId || typeof turn.status !== 'string') {
          const observed = this.observedTurn?.(args.sessionId, args.turnId)
          return observed
            ? {
              status: 'observed',
              runtime: 'codex',
              sessionId: args.sessionId,
              turnId: observed.turnId,
              turnStatus: observed.status,
              observation: 'current-connection-only',
            }
            : { status: 'unavailable', reason: 'turn-state-unavailable' }
        }
        return {
          status: 'observed',
          runtime: 'codex',
          sessionId: args.sessionId,
          turnId: args.turnId,
          turnStatus: turn.status,
        }
      }
      if (state === 'notLoaded') return { status: 'unavailable', reason: 'session-not-loaded' }
      if (state !== 'active' && state !== 'idle') return { status: 'unavailable', reason: 'session-state-unavailable' }
      const page = object(
        await this.native.nativeRequest('thread/turns/list', {
          threadId: args.sessionId,
          limit: 1,
          itemsView: 'notLoaded',
          sortDirection: 'desc',
        }).catch(() => undefined),
      )
      if (!page) {
        if (!this.observedTurn) return { status: 'unavailable', reason: 'turn-state-unavailable' }
        const observed = this.observedTurn?.(args.sessionId)
        if (state === 'idle') return { status: 'idle', runtime: 'codex', sessionId: args.sessionId }
        if (observed && active(observed.status)) {
          return {
            status: 'active',
            runtime: 'codex',
            sessionId: args.sessionId,
            turnId: observed.turnId,
            observation: 'current-connection-only',
          }
        }
        return { status: 'unavailable', reason: 'turn-state-unavailable' }
      }
      if (!Array.isArray(page?.data) || page.data.length > 1) {
        return { status: 'unavailable', reason: 'turn-state-unavailable' }
      }
      const turn = object(page.data[0])
      if (state === 'active') {
        if (!turn || !identifier(turn.id) || !active(turn.status)) {
          return { status: 'unavailable', reason: 'turn-state-unavailable' }
        }
        return { status: 'active', runtime: 'codex', sessionId: args.sessionId, turnId: turn.id }
      }
      if (turn && active(turn.status)) return { status: 'unavailable', reason: 'turn-state-unavailable' }
      return {
        status: 'idle',
        runtime: 'codex',
        sessionId: args.sessionId,
        ...(identifier(turn?.id) && typeof turn?.status === 'string'
          ? { lastTurn: { turnId: turn.id, status: turn.status } }
          : {}),
      }
    } catch {
      return { status: 'unavailable', reason: 'turn-state-unavailable' }
    }
  }

  async control(input: unknown, sourceSessionId: string, beforeEffect: EffectCheck): Promise<Result> {
    const args = object(input)
    if (
      !args
      || Object.keys(args).some(key =>
        !['runtime', 'sessionId', 'turnId', 'action', 'message', 'operationId'].includes(key)
      )
      || !runtimes.includes(args.runtime as typeof runtimes[number]) || !identifier(args.sessionId)
      || !identifier(args.turnId) || !operationId(args.operationId)
      || (args.action !== 'steer' && args.action !== 'interrupt')
      || (args.action === 'steer'
        ? typeof args.message !== 'string' || args.message.trim().length === 0 || args.message.length > 100_000
          || args.message.includes('\0')
        : args.message !== undefined)
    ) return { status: 'rejected', reason: 'invalid-session-turn-request' }
    if (args.runtime !== 'codex') return { status: 'unavailable', reason: 'runtime-turn-control-unavailable' }
    if (!identifier(sourceSessionId) || sourceSessionId === args.sessionId) {
      return { status: 'rejected', reason: 'session-turn-source-unavailable' }
    }
    const request = {
      sessionId: args.sessionId,
      turnId: args.turnId,
      action: args.action as Action,
      operationId: args.operationId,
      ...(typeof args.message === 'string' ? { message: args.message } : {}),
      sourceSessionId,
    }
    return await this.operations.once(
      'turn-control',
      request,
      sourceSessionId,
      markDispatch => this.perform(request, beforeEffect, markDispatch),
      true,
    )
  }

  private async perform(
    input: {
      readonly sessionId: string
      readonly turnId: string
      readonly action: Action
      readonly operationId: string
      readonly message?: string
      readonly sourceSessionId: string
    },
    beforeEffect: EffectCheck,
    markDispatch: () => Promise<void>,
  ): Promise<Result> {
    const base = {
      runtime: 'codex',
      sessionId: input.sessionId,
      turnId: input.turnId,
      operationId: input.operationId,
      action: input.action,
    }
    const state = await this.status({ runtime: 'codex', sessionId: input.sessionId })
    if (state.status !== 'active' || state.turnId !== input.turnId) {
      return state.status === 'unavailable'
        ? { ...base, status: 'unavailable', reason: 'turn-state-unavailable', dispatch: 'not-dispatched' }
        : { ...base, status: 'rejected', reason: 'turn-changed', dispatch: 'not-dispatched' }
    }
    try {
      if (!await beforeEffect()) {
        return { ...base, status: 'rejected', reason: 'session-turn-authority-changed', dispatch: 'not-dispatched' }
      }
    } catch {
      return { ...base, status: 'rejected', reason: 'session-turn-authority-unavailable', dispatch: 'not-dispatched' }
    }
    if (input.action === 'interrupt') {
      await markDispatch()
      try {
        const result = await this.interrupt.interruptExact(input.sessionId, input.turnId, beforeEffect)
        if (result === 'interrupted') return { ...base, status: 'interrupted' }
        if (result === 'already-completed') return { ...base, status: 'already-completed' }
        if (result === 'authority-changed') {
          return { ...base, status: 'rejected', reason: 'session-turn-authority-changed' }
        }
        return { ...base, status: 'reconciliation-required', reason: 'interrupt-unconfirmed' }
      } catch {
        return { ...base, status: 'reconciliation-required', reason: 'interrupt-unconfirmed' }
      }
    }
    const originSessionId = sanitizeEnvelopeHeaderText(input.sourceSessionId, 256) ?? 'unknown'
    const cleanOperationId = sanitizeEnvelopeHeaderText(input.operationId, 256)
    const delegatedText = formatMessageEnvelope({
      header: {
        kind: 'agent-delegated',
        ...(cleanOperationId ? { operationId: cleanOperationId } : {}),
        source: { originSession: { sessionId: originSessionId } },
      },
      body: input.message ?? '',
    })
    await markDispatch()
    try {
      const result = object(
        await this.native.nativeRequest('turn/steer', {
          threadId: input.sessionId,
          expectedTurnId: input.turnId,
          clientUserMessageId: input.operationId,
          input: [{
            type: 'text',
            text: delegatedText,
            text_elements: [],
          }],
        }),
      )
      const refused = delegatedTurnRefusal(result)
      if (refused) return { ...base, ...refused }
      if (result?.cordisxSteerRejected === true) return { ...base, status: 'rejected', reason: 'turn-changed' }
      if (result?.turnId !== input.turnId) {
        return { ...base, status: 'reconciliation-required', reason: 'steer-unconfirmed' }
      }
      return { ...base, status: 'accepted', origin: 'agent-delegated' }
    } catch {
      return { ...base, status: 'reconciliation-required', reason: 'steer-unconfirmed' }
    }
  }
}

/** Bind one controller to the existing launch and retain its Channel authority boundary. */
export function sessionTurnAuthority(
  native: Native,
  options: { readonly channel?: unknown; readonly chatSettingsGuard?: Guard },
  scope?: { homeDir: string; profileId: string; appId?: string },
) {
  const storage = sessionOperationStorage(scope, 'turn-control')
  return {
    ...(options.channel !== undefined && options.chatSettingsGuard === undefined
      ? {}
      : { sessionTurns: new SessionTurnControl(native, undefined, undefined, undefined, storage) }),
    sessionTurnGuard: async (args: Record<string, unknown>, metadata?: unknown) =>
      options.chatSettingsGuard
        ? await options.chatSettingsGuard('session-turn-control', args, metadata)
        : options.channel === undefined
        ? undefined
        : { status: 'unavailable', reason: 'channel-guard-unavailable' },
  }
}

export function delegatedTurnRefusal(value: Readonly<Record<string, unknown>> | undefined) {
  if (value?.cordisxSendRejected === 'CX-SEND-EXACT-AUTH') {
    const detail = value.cordisxSendRejectedDetail
    const details = [
      'evidence-unavailable',
      'witness-unavailable',
      'witness-check-unavailable',
      'native-call-unavailable',
      'native-call-consumed-or-ambiguous',
      'native-call-mismatch',
      'desktop-decision-unavailable',
      'desktop-decision-unconfirmed',
      'desktop-decision-mismatch',
    ]
    return {
      status: 'rejected' as const,
      reason: 'send-association-unavailable',
      code: 'CX-SEND-EXACT-AUTH',
      ...(typeof detail === 'string' && details.includes(detail) ? { associationDetail: detail } : {}),
    }
  }
  if (value?.cordisxSendRejected === 'CX-SEND-PROVIDER') {
    if (value.cordisxSendRejectedDetail === 'same-owner-or-provider-unavailable') {
      return {
        status: 'rejected' as const,
        reason: 'session-scope-or-provider-unavailable',
        code: 'CX-SEND-PROVIDER',
      }
    }
    return { status: 'rejected' as const, reason: 'provider-state-unavailable', code: 'CX-SEND-PROVIDER' }
  }
  if (value?.cordisxSendRejected === 'CX-SEND-CONFIRM') {
    return { status: 'rejected' as const, reason: 'provider-switch-unconfirmed', code: 'CX-SEND-CONFIRM' }
  }
  if (value?.cordisxSendRejected === 'CX-SEND-BUSY') {
    return { status: 'rejected' as const, reason: 'provider-switch-in-progress', code: 'CX-SEND-BUSY' }
  }
  return undefined
}
