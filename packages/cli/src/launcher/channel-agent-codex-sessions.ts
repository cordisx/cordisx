import { isDeepStrictEqual } from 'node:util'
import { type ChannelAgentCodexSession, ChannelAgentCodexStore } from './channel-agent-codex-store.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import type { CodexChatConfiguration } from './codex-chat-configuration.js'
import type { SessionNativeOperations } from './session-native-operations.js'

type Data = Record<string, unknown>
const object = (value: unknown): Data =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : {}
const identifier = (value: unknown, max = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0\r\n]/u.test(value)
const only = (value: Data, allowed: readonly string[]) => Object.keys(value).every(key => allowed.includes(key))

export interface ChannelCodexScope {
  readonly owner: string
  readonly source: string
  readonly turn: string
  readonly sourceSelection: Data
  guard(): Promise<boolean>
  validate(selection: { runtime: 'codex'; providerId: string; model: string; projectId: string }): Promise<boolean>
}

/** Channel agents can access only their own independently created native sessions. */
export class ChannelAgentCodexSessions {
  constructor(
    private readonly input: {
      readonly store: ChannelAgentCodexStore
      readonly suite: SessionNativeOperations
      readonly configuration: CodexChatConfiguration
      readonly execution: ChatExecutionPreferences
      readonly catalog: () => Promise<readonly { providerId: string; models: readonly { id: string }[] }[]>
    },
  ) {}

  private async project(scope: ChannelCodexScope, projectId: string, cwd?: string, readOnly = false) {
    const project = await this.input.configuration.prepareProject(projectId, readOnly, scope.source, scope.turn)
    return typeof project.cwd === 'string' && (cwd === undefined || project.cwd === cwd) ? project : undefined
  }

  private selection(session: ChannelAgentCodexSession) {
    return {
      runtime: 'codex' as const,
      providerId: session.providerId,
      model: session.model,
      projectId: session.projectId,
    }
  }

  private async allowed(scope: ChannelCodexScope, session: ChannelAgentCodexSession, preparing = false) {
    if (
      (!preparing && session.state !== 'ready') || session.owner !== scope.owner || !await scope.guard()
      || !await scope.validate(this.selection(session))
    ) {
      return false
    }
    const project = await this.project(scope, session.projectId, session.cwd)
    if (!project) return false
    const confined = await this.input.configuration.verifyAgentCreatedProject(
      session.sessionId,
      session.projectId,
      session.cwd,
      scope.source,
      scope.turn,
      { providerId: session.providerId, model: session.model },
      async () =>
        session.state === 'ready'
        && isDeepStrictEqual(await this.input.store.session(session.sessionId), session)
        && await scope.guard() && await scope.validate(this.selection(session))
        && !!await this.project(scope, session.projectId, session.cwd),
    )
    const observed = await this.input.suite.read({ runtime: 'codex', sessionId: session.sessionId, view: 'thread' })
    const thread = object(object(observed.value).thread)
    return confined && observed.status === 'observed' && thread.id === session.sessionId && thread.cwd === session.cwd
      && (thread.modelProvider == null || thread.modelProvider === session.providerId)
      && (thread.model == null || thread.model === session.model)
      && await scope.guard()
  }

  private async effect(
    scope: ChannelCodexScope,
    args: Data,
    operation: string,
    action: () => Promise<Data>,
  ): Promise<Data> {
    if (typeof args.operationId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/u.test(args.operationId)) {
      return { status: 'rejected', reason: 'operation-id-required' }
    }
    const ticket = await this.input.store.reserve(scope.owner, args.operationId, { operation, args })
    if (!ticket.claimed) return ticket.result
    let result: Data
    try {
      result = await action()
    } catch {
      result = { status: 'reconciliation-required', reason: 'native-operation-unconfirmed' }
    }
    try {
      await this.input.store.settle(ticket, result)
      return { ...result, operationId: args.operationId }
    } catch {
      return {
        status: 'reconciliation-required',
        reason: 'operation-record-unconfirmed',
        operationId: args.operationId,
      }
    }
  }

  private async sessionEffect(
    scope: ChannelCodexScope,
    args: Data,
    operation: string,
    session: ChannelAgentCodexSession,
    action: (check: () => Promise<boolean>) => Promise<Data>,
  ) {
    return await this.effect(scope, args, operation, async () => {
      let release: (() => Promise<void>) | undefined
      try {
        release = await this.input.store.lock(session.sessionId)
      } catch {
        return { status: 'rejected', reason: 'session-operation-busy' }
      }
      try {
        const current = await this.input.store.session(session.sessionId)
        if (!current || current.state !== 'ready') {
          return { status: 'reconciliation-required', reason: 'previous-session-effect-unconfirmed' }
        }
        if (!await this.allowed(scope, current)) {
          return { status: 'rejected', reason: 'channel-session-selection-denied' }
        }
        const pending = await this.input.store.changeState(current, 'uncertain')
        const check = async () =>
          isDeepStrictEqual(await this.input.store.session(session.sessionId), pending)
          && await this.allowed(scope, pending, true)
        const result = await action(check)
        // A submitted answer consumes its one-use reference but does not mean the turn completed.
        if (
          ['accepted', 'interrupted', 'already-completed', 'rejected', 'expired', 'submitted']
            .includes(String(result.status))
          && await scope.guard()
        ) {
          await this.input.store.markReady(pending)
        }
        return result
      } finally {
        await release()
      }
    })
  }

  async call(operation: string, args: Data, scope: ChannelCodexScope): Promise<Data> {
    const params = object(args.params)
    if (args.params !== undefined && params !== args.params) return { status: 'rejected', reason: 'invalid-parameters' }
    if (!await scope.guard()) return { status: 'rejected', reason: 'channel-session-authority-changed' }
    if (operation === 'list') {
      if (
        args.view !== undefined && args.view !== 'all' || !only(params, ['limit', 'cursor'])
        || params.limit !== undefined && (!Number.isInteger(params.limit) || Number(params.limit) < 1
            || Number(params.limit) > 100)
        || params.cursor !== undefined && (typeof params.cursor !== 'string' || !/^\d{1,8}$/u.test(params.cursor))
      ) return { status: 'rejected', reason: 'invalid-session-page' }
      const sessions = await this.input.store.sessions(scope.owner)
      const checks = await Promise.all(sessions.map(session => this.allowed(scope, session, true)))
      const visible = sessions.filter((_session, index) => checks[index])
      const offset = Number(params.cursor ?? 0), limit = Number(params.limit ?? 50)
      if (offset > visible.length) return { status: 'rejected', reason: 'invalid-session-page' }
      return {
        status: 'observed',
        runtime: 'codex',
        data: visible.slice(offset, offset + limit).map(({ owner: _owner, ...session }) => session),
        nextCursor: offset + limit < visible.length ? String(offset + limit) : null,
      }
    }
    if (operation === 'create') return await this.create(args, scope, params)
    if (!identifier(args.sessionId)) return { status: 'rejected', reason: 'invalid-session-id' }
    const session = await this.input.store.session(args.sessionId)
    if (!session || session.owner !== scope.owner) return { status: 'rejected', reason: 'session-not-owned' }
    const reading = ['read', 'watch'].includes(operation) || operation === 'requests' && args.action === 'list'
    if (!await this.allowed(scope, session, reading)) {
      return session.state !== 'ready' && !reading
        ? { status: 'reconciliation-required', reason: 'previous-session-effect-unconfirmed' }
        : { status: 'rejected', reason: 'channel-session-selection-denied' }
    }
    const check = () => this.allowed(scope, session, reading)
    if (operation === 'read') {
      if (!['thread', 'turn-status', 'turns', 'items', 'goal'].includes(String(args.view))) {
        return { status: 'unavailable', reason: 'channel-session-view-unsupported' }
      }
      const result = await this.input.suite.read(args)
      return await check() ? result : { status: 'rejected', reason: 'channel-session-authority-changed' }
    }
    if (operation === 'watch') {
      const result = await this.input.suite.watch(args)
      return await check() ? result : { status: 'rejected', reason: 'channel-session-authority-changed' }
    }
    if (operation === 'requests') {
      if (args.action !== 'list') {
        return await this.sessionEffect(
          scope,
          args,
          operation,
          session,
          async before => object(await this.input.suite.requests(args, before)),
        )
      }
      const result = await this.input.suite.requests(args, check)
      return await check() ? object(result) : { status: 'rejected', reason: 'channel-session-authority-changed' }
    }
    if (operation === 'send') {
      const inputItems = typeof params.input === 'string'
        ? (params.input.length > 0 && params.input.length <= 100_000
          ? [{ type: 'text', text: params.input, text_elements: [] }]
          : undefined)
        : params.input
      if (
        !only(params, ['input']) || !Array.isArray(inputItems) || !inputItems.length
        || inputItems.some(item => object(item).type !== 'text' || typeof object(item).text !== 'string')
      ) {
        return { status: 'rejected', reason: 'channel-session-input-unsupported' }
      }
      const normalizedArgs = inputItems === params.input ? args : { ...args, params: { ...params, input: inputItems } }
      return await this.sessionEffect(
        scope,
        normalizedArgs,
        operation,
        session,
        before => this.input.suite.send(normalizedArgs, scope.source, before),
      )
    }
    if (operation === 'interrupt') {
      return await this.sessionEffect(
        scope,
        args,
        operation,
        session,
        before => this.input.suite.interrupt(args, scope.source, before),
      )
    }
    if (operation === 'manage') {
      if (!['resume', 'rename', 'archive', 'unarchive', 'compact', 'revert', 'delete'].includes(String(args.action))) {
        return { status: 'unavailable', reason: 'channel-session-action-unsupported' }
      }
      const allowed = args.action === 'rename' ? ['name'] : args.action === 'revert' ? ['numTurns'] : []
      if (!only(params, allowed)) return { status: 'rejected', reason: 'invalid-session-action' }
      return await this.sessionEffect(
        scope,
        args,
        operation,
        session,
        before => this.input.suite.manage(args, scope.source, before),
      )
    }
    return { status: 'unavailable', reason: 'channel-session-operation-unsupported' }
  }

  private async create(args: Data, scope: ChannelCodexScope, params: Data): Promise<Data> {
    if (
      args.kind !== 'task'
      || !only(params, ['prompt', 'projectId', 'providerId', 'model', 'target'])
      || typeof params.prompt !== 'string' || !params.prompt.trim()
      || params.prompt.length > 100_000 || params.prompt.includes('\0')
    ) return { status: 'rejected', reason: 'invalid-session-create' }
    const target = object(params.target)
    if (
      params.target !== undefined && (!only(target, ['type', 'projectId']) || target.type !== 'project')
      || params.projectId !== undefined && target.projectId !== undefined && params.projectId !== target.projectId
    ) {
      return { status: 'rejected', reason: 'invalid-session-target' }
    }
    const projectId = params.projectId ?? target.projectId ?? scope.sourceSelection.projectId
    const providerId = params.providerId ?? scope.sourceSelection.providerId
    const model = params.model
      ?? (providerId === scope.sourceSelection.providerId ? scope.sourceSelection.model : undefined)
    if (!identifier(projectId) || !identifier(providerId, 128) || !identifier(model)) {
      return { status: 'rejected', reason: 'project-provider-model-required' }
    }
    const selection = { runtime: 'codex' as const, projectId, providerId, model }
    if (!await scope.validate(selection)) return { status: 'rejected', reason: 'channel-session-selection-denied' }
    if (
      !(await this.input.catalog()).some(provider =>
        provider.providerId === providerId && provider.models.some(candidate => candidate.id === model)
      )
    ) return { status: 'rejected', reason: 'selection-outside-catalog' }
    const sourceIsCodex = !scope.sourceSelection.runtime || scope.sourceSelection.runtime === 'codex'
    const source = sourceIsCodex ? this.input.execution.read('local', scope.source) : undefined
    const effective = object(source?.effective), sandbox = object(effective.sandbox)
    if (
      sourceIsCodex && (source?.application !== 'applied' || source.turnId !== scope.turn
        || !['readOnly', 'workspaceWrite', 'dangerFullAccess'].includes(String(sandbox.type))
        || !['untrusted', 'on-request', 'never'].includes(String(effective.approvalPolicy))
        || effective.activePermissionProfile != null)
    ) {
      return { status: 'rejected', reason: 'source-execution-unconfirmed' }
    }
    const readOnly = sourceIsCodex && sandbox.type === 'readOnly'
    const project = await this.project(scope, projectId, undefined, readOnly)
    if (!project || typeof project.cwd !== 'string') return { status: 'rejected', reason: 'project-unavailable' }
    const approval = sourceIsCodex ? effective.approvalPolicy : 'on-request'
    const reviewer = sourceIsCodex && ['user', 'auto_review'].includes(String(effective.approvalsReviewer))
      ? effective.approvalsReviewer
      : undefined
    const check = async () =>
      await scope.guard() && await scope.validate(selection)
      && !!await this.project(scope, projectId, project.cwd, readOnly)
      && (!sourceIsCodex || isDeepStrictEqual(this.input.execution.read('local', scope.source), source))
    return await this.effect(scope, args, 'create', async () => {
      if (!await check()) return { status: 'rejected', reason: 'channel-session-authority-changed' }
      const created = await this.input.suite.nativeEffect(
        'thread/start',
        {
          params: {
            ...project,
            modelProvider: providerId,
            model,
            approvalPolicy: approval,
            ...(reviewer ? { approvalsReviewer: reviewer } : {}),
          },
        },
        scope.source,
        check,
      )
      if (created.status !== 'accepted') return created
      const result = object(created.value), thread = object(result.thread)
      if (!identifier(thread.id) || thread.id === scope.source) {
        return { status: 'reconciliation-required', reason: 'native-session-id-unconfirmed' }
      }
      const session: ChannelAgentCodexSession = {
        sessionId: thread.id,
        owner: scope.owner,
        projectId,
        cwd: project.cwd as string,
        providerId,
        model,
        state: 'preparing',
      }
      try {
        await this.input.store.saveSession(session)
      } catch {
        return { status: 'reconciliation-required', reason: 'session-ownership-unconfirmed', sessionId: thread.id }
      }
      if (
        !await check() || !await this.input.configuration.bindAgentCreatedProject(
          thread.id,
          projectId,
          scope.source,
          scope.turn,
          check,
        )
      ) {
        return { status: 'reconciliation-required', reason: 'session-project-unconfirmed', sessionId: thread.id }
      }
      const beforeTurn = async () => await check() && await this.allowed(scope, session, true)
      if (!await beforeTurn()) {
        return { status: 'reconciliation-required', reason: 'session-project-unconfirmed', sessionId: thread.id }
      }
      const sent = await this.input.suite.sendFresh(
        {
          runtime: 'codex',
          sessionId: thread.id,
          operationId: args.operationId,
          mode: 'start',
          params: { input: [{ type: 'text', text: params.prompt, text_elements: [] }] },
        },
        scope.source,
        beforeTurn,
      )
      if (sent.status !== 'accepted') return { ...sent, sessionId: thread.id }
      try {
        await this.input.store.markReady(session)
      } catch {
        return { status: 'reconciliation-required', reason: 'session-ownership-unconfirmed', sessionId: thread.id }
      }
      return { ...sent, status: 'started' }
    })
  }
}
