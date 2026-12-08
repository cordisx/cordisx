import { randomUUID } from 'node:crypto'
import type { NativeMarkedRequest, NativeSubmissionController } from './native-submission-controller.js'

type Route = {
  callId: string
  sourceThreadId: string
  token: string
  providerId: string
  model: string
  reasoningEffort?: import('../model-reasoning-capabilities.js').ModelReasoningEffort
  serviceTier?: 'priority' | null
  reasoningExplicit?: boolean
  fastExplicit?: boolean
  transient?: boolean
  resumeToken?: string
  configOverrides: Readonly<Record<string, unknown>>
  phase: 'start' | 'turn' | 'complete' | 'uncertain'
  threadId?: string
  requestId?: string | number
  authorized?: boolean
}
const valid = (value: unknown): value is string => typeof value === 'string' && /^[^\0\r\n]{1,512}$/u.test(value)

/** A private operation token follows one admitted native creation, never the next global request. */
export class NativeAgentTaskRouting {
  private readonly routes = new Map<string, Route>()
  private closed = false
  confirmed(callId: string, threadId: string): boolean {
    return [...this.routes.values()].some(route =>
      route.callId === callId && route.threadId === threadId && route.phase === 'complete'
    )
  }
  claimed(callId: string): boolean {
    return [...this.routes.values()].some(route => route.callId === callId && route.phase !== 'uncertain')
  }
  /** The native thread retains its credential binding; only transient completed routing is retired. */
  retireCompleted(callId: string): void {
    for (const [token, route] of this.routes) {
      if (route.callId === callId && route.phase === 'complete') this.routes.delete(token)
    }
  }
  constructor(
    private readonly controller: NativeSubmissionController,
    private readonly validate: (selection: {
      providerId: string
      model: string
      reasoningEffort?: import('../model-reasoning-capabilities.js').ModelReasoningEffort
      serviceTier?: 'priority' | null
      reasoningExplicit?: boolean
      fastExplicit?: boolean
    }) => Promise<boolean> = async () => true,
    private readonly validateImage: (selection: { providerId: string; model: string }) => Promise<boolean> = async () =>
      false,
  ) {}

  async prepare(
    input: {
      callId: string
      sourceThreadId: string
      providerId: string
      model: string
      reasoningEffort?: import('../model-reasoning-capabilities.js').ModelReasoningEffort
      serviceTier?: 'priority' | null
      reasoningExplicit?: boolean
      fastExplicit?: boolean
      transient?: boolean
    },
  ) {
    if (
      this.closed || ![input.callId, input.sourceThreadId, input.providerId, input.model].every(valid)
      || this.routes.size >= 128
    ) {
      throw new Error('Native task routing unavailable')
    }
    const prepared = input.providerId === 'openai'
      ? { kind: 'native' as const, configOverrides: {} }
      : await this.controller.prepareThreadResume({
        threadId: input.sourceThreadId,
        providerId: input.providerId,
        model: input.model,
      })
    if (prepared.kind !== 'resume' && prepared.kind !== 'native') {
      throw new Error('Native task credentials unavailable')
    }
    if (this.closed) {
      if (prepared.kind === 'resume') {
        await this.controller.completeThreadResume({
          threadId: input.sourceThreadId,
          resumeToken: prepared.resumeToken,
          succeeded: false,
        })
      }
      throw new Error('Native task routing retired')
    }
    const token = randomUUID()
    this.routes.set(token, { ...input, token, ...prepared, phase: 'start' })
    return {
      token,
      model: input.model,
      ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
    }
  }

  async consume(request: NativeMarkedRequest): Promise<unknown | undefined> {
    const route = this.routes.get(request.operationToken)
    if (!route) return undefined
    if (this.closed) return { kind: 'reject', reason: 'unknown-token' }
    if (!await this.validate(route)) {
      route.phase = 'uncertain'
      return { kind: 'reject', reason: 'selection-outside-catalog' }
    }
    if (route.requestId !== undefined || route.phase === 'uncertain' || route.phase === 'complete') {
      return { kind: 'reject', reason: 'request-mismatch' }
    }
    if (
      route.phase === 'start'
        ? request.method !== 'thread/start' || request.threadId !== undefined
        : request.method !== 'turn/start' || request.threadId !== route.threadId
    ) return { kind: 'reject', reason: 'request-mismatch' }
    route.requestId = request.requestId
    route.authorized = false
    return {
      kind: 'dispatch',
      agentTask: true,
      model: route.model,
      providerId: route.providerId,
      configOverrides: route.configOverrides,
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      ...(route.serviceTier === undefined ? {} : { serviceTier: route.serviceTier }),
    }
  }

  async authorize(
    token: string,
    requestId: string | number,
    hasImage = false,
  ): Promise<boolean | 'image-unavailable' | undefined> {
    const route = this.routes.get(token)
    if (!route) return undefined
    if (this.closed) return false
    if (
      route.requestId !== requestId || route.phase === 'uncertain' || route.authorized || !await this.validate(route)
    ) return false
    if (hasImage && !await this.validateImage(route).catch(() => false)) return 'image-unavailable'
    if (this.closed || this.routes.get(token) !== route || route.requestId !== requestId || route.authorized) {
      return false
    }
    route.authorized = true
    return true
  }

  async validateForWrite(token: string, requestId: string | number): Promise<boolean | undefined> {
    const route = this.routes.get(token)
    if (!route) return undefined
    const current = () =>
      !this.closed && this.routes.get(token) === route && route.requestId === requestId
      && route.authorized === true && route.phase !== 'uncertain' && route.phase !== 'complete'
    if (!current()) return false
    if (
      route.resumeToken !== undefined && !await this.controller.validateThreadResumeWrite?.({
        threadId: route.sourceThreadId,
        resumeToken: route.resumeToken,
        providerId: route.providerId,
        model: route.model,
      })
    ) return false
    return current()
  }

  async complete(input: {
    operationToken: string
    requestId: string | number
    succeeded: boolean
    notDispatched?: boolean
    boundThreadId?: string
    providerId?: string
    model?: string
  }): Promise<boolean> {
    const route = this.routes.get(input.operationToken)
    if (!route) return false
    if (route.requestId !== input.requestId) return true
    if (!input.succeeded && input.notDispatched) {
      delete route.requestId
      delete route.authorized
      return true
    }
    if (route.authorized !== true) return true
    if (!input.succeeded) {
      route.phase = 'uncertain'
      return true
    }
    if (route.phase === 'start' && valid(input.boundThreadId)) {
      if (input.providerId !== route.providerId || input.model !== route.model) {
        route.phase = 'uncertain'
        return true
      }
      route.threadId = input.boundThreadId
      // Native credentials are bound to the returned id, not the calling task.
      const committed = route.resumeToken === undefined || await this.controller.completeThreadResume({
        threadId: route.sourceThreadId,
        createdThreadId: route.threadId,
        resumeToken: route.resumeToken,
        succeeded: true,
      })
      if (!committed) {
        route.phase = 'uncertain'
        return true
      }
      route.phase = 'turn'
      delete route.requestId
      delete route.authorized
    } else if (route.phase === 'turn') {
      route.phase = 'complete'
      if (route.transient) this.routes.delete(route.token)
    } else route.phase = 'uncertain'
    return true
  }

  async close() {
    this.closed = true
    for (const route of this.routes.values()) {
      if (route.resumeToken === undefined) continue
      await this.controller.completeThreadResume({
        threadId: route.sourceThreadId,
        resumeToken: route.resumeToken,
        succeeded: false,
      }).catch(() => undefined)
    }
    this.routes.clear()
  }
}
