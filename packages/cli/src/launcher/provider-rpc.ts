import { validQuestionAnswer } from '../platform-question.js'
import { isConfigureIdleModel, isFastModeChange, validCreationSettings } from '../platform-creation-settings.js'
import { MAX_PLATFORM_NODE_IDS, MAX_PLATFORM_PROVIDER_IDS } from '../renderer/platform/platform-manifest.js'
import type { ProviderFleet } from '../providers/fleet.js'

export const PROVIDER_BINDING = '__cordisxProviderRequestV1'
export const PROVIDER_RECEIVER = '__cordisxProviderReceiveV1'
export const MAX_PROVIDER_REQUEST_BYTES = 128 * 1024
export const MAX_PROVIDER_REQUESTS = 8

export type ProviderRpcOperation =
  | 'agent-loop.control'
  | 'status'
  | 'availability'
  | 'models.list'
  | 'mcp.review-catalog'
  | 'tasks.list'
  | 'tasks.read'
  | 'tasks.create'
  | 'tasks.control'
  | 'turns.submit'
  | 'turns.control'
  | 'agent-loop.create'
  | 'agent-loop.lifecycle.read'
  | 'agent-loop.v4.create'
  | 'agent-loop.v4.bind'
  | 'agent-loop.v4.send'
  | 'agent-loop.v4.approval.decide'
  | 'agent-loop.v4.introduction.request'
  | 'agent-loop.v4.introduction.cancel'
  | 'agent-loop.v4.lifecycle.read'
  | 'agent-loop.v4.session.resolve'

export interface ProviderBindingRequest {
  readonly requestId: string
  readonly token: string
  readonly operation: ProviderRpcOperation
  readonly input: unknown
  readonly generation?: string
}

const OPERATIONS: readonly ProviderRpcOperation[] = [
  'agent-loop.control',
  'status',
  'availability',
  'models.list',
  'mcp.review-catalog',
  'tasks.list',
  'tasks.read',
  'tasks.create',
  'tasks.control',
  'turns.submit',
  'turns.control',
  'agent-loop.create',
  'agent-loop.lifecycle.read',
  'agent-loop.v4.create',
  'agent-loop.v4.bind',
  'agent-loop.v4.send',
  'agent-loop.v4.approval.decide',
  'agent-loop.v4.introduction.request',
  'agent-loop.v4.introduction.cancel',
  'agent-loop.v4.lifecycle.read',
  'agent-loop.v4.session.resolve',
]

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function exact(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  const result = object(value, label)
  const unknown = Object.keys(result).find(key => !keys.includes(key))
  if (unknown !== undefined) throw new Error(`${label} contains unknown field ${unknown}`)
  return result
}

function text(value: unknown, label: string, maximum = 4096): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maximum) throw new Error(`${label} is invalid`)
  return value
}

function providerIds(value: unknown): void {
  if (value === undefined) return
  if (
    !Array.isArray(value) || value.length > MAX_PLATFORM_PROVIDER_IDS
    || value.some(item => typeof item !== 'string' || item.length === 0 || item.length > 128)
  ) {
    throw new Error('providerIds is invalid')
  }
  if (new Set(value).size !== value.length) throw new Error('providerIds contains duplicates')
}

function nodeIds(value: unknown): void {
  if (value === undefined) return
  if (
    !Array.isArray(value) || value.length > MAX_PLATFORM_NODE_IDS
    || value.some(item => typeof item !== 'string' || item.length === 0 || item.length > 128)
  ) {
    throw new Error('nodeIds is invalid')
  }
  if (new Set(value).size !== value.length) throw new Error('nodeIds contains duplicates')
}

function sessionRef(value: unknown): void {
  const ref = exact(value, ['providerId', 'remoteSessionId'], 'session')
  text(ref.providerId, 'session.providerId', 128)
  text(ref.remoteSessionId, 'session.remoteSessionId', 512)
}

function modelRef(value: unknown): void {
  const ref = exact(value, ['providerId', 'modelId'], 'model')
  text(ref.providerId, 'model.providerId', 128)
  text(ref.modelId, 'model.modelId', 512)
}

function agentLoopScope(value: unknown): void {
  const scope = exact(value, ['profileId', 'compositionGeneration', 'ownerKey'], 'AgentLoop scope')
  text(scope.profileId, 'AgentLoop scope.profileId', 128)
  text(scope.compositionGeneration, 'AgentLoop scope.compositionGeneration', 256)
  text(scope.ownerKey, 'AgentLoop scope.ownerKey', 1024)
}

function agentLoopCommand(value: unknown): void {
  object(value, 'AgentLoop command')
  const encoded = JSON.stringify(value)
  if (Buffer.byteLength(encoded) > 1024 * 1024) throw new Error('AgentLoop command exceeds its byte limit')
}

function agentLoopBinding(value: unknown): void {
  const binding = exact(value, ['bindingId', 'generation'], 'AgentLoop binding')
  text(binding.bindingId, 'AgentLoop binding.bindingId', 512)
  if (!Number.isInteger(binding.generation) || (binding.generation as number) < 1) {
    throw new Error('AgentLoop binding.generation is invalid')
  }
}

function agentLoopDefinition(value: unknown): void {
  const definition = exact(value, ['agentId', 'revision'], 'AgentLoop definition')
  text(definition.agentId, 'AgentLoop definition.agentId', 128)
  text(definition.revision, 'AgentLoop definition.revision', 512)
}

function agentLoopV4Base(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const input = exact(value, ['scope', 'command', 'operationId', ...keys], 'AgentLoop v4 input')
  agentLoopScope(input.scope)
  agentLoopCommand(input.command)
  text(input.operationId, 'AgentLoop operationId', 512)
  return input
}

function validateInput(operation: ProviderRpcOperation, value: unknown): void {
  if (operation === 'agent-loop.control') {
    const input = exact(value, ['scope', 'action', 'value'], 'controlled turn')
    agentLoopScope(input.scope)
    if (!['submit', 'cancel', 'read', 'dispose'].includes(String(input.action))) throw new Error('invalid action')
    if (input.action === 'dispose') {
      if (input.value !== undefined) throw new Error('dispose takes no value')
    } else {
      agentLoopCommand(input.value)
      const value = exact(
        input.value,
        input.action === 'submit'
          ? ['commandId', 'binding', 'content', 'deadline']
          : input.action === 'cancel'
          ? ['commandId', 'target']
          : ['contract', 'binding', 'turn', 'commandId', 'deadline'],
        'control value',
      )
      if (input.action === 'submit') {
        text(value.commandId, 'commandId', 512)
        if (!Number.isSafeInteger(value.deadline)) throw new Error('invalid deadline')
        if (!Array.isArray(value.content) || value.content.length < 1 || value.content.length > 128) {
          throw new Error('invalid content')
        }
        for (const part of value.content) {
          const item = exact(part, ['kind', 'text'], 'content part')
          if (item.kind !== 'text') throw new Error('unsupported content')
          text(item.text, 'text', 65_536)
        }
      }
      if (input.action === 'cancel') text(value.commandId, 'commandId', 512)
      const target = input.action === 'cancel'
        ? exact(value.target, ['contract', 'binding', 'turn', 'commandId', 'deadline'], 'target')
        : value
      if (input.action !== 'submit') {
        if (target.contract !== 'cordisx.agent-loop-controlled-turn/v1' || !Number.isSafeInteger(target.deadline)) {
          throw new Error('invalid target')
        }
        text(target.turn, 'turn', 512)
        text(target.commandId, 'commandId', 512)
      }
      const binding = object(target.binding, 'task binding')
      if (
        binding.contract !== 'cordisx.agent-loop-task-binding/v4' || binding.schemaVersion !== 4
        || binding.state !== 'active'
      ) throw new Error('invalid binding')
      text(binding.task, 'task', 512)
      agentLoopBinding(binding.binding)
      agentLoopDefinition(binding.definition)
    }
    return
  }
  if (operation === 'status' || operation === 'availability') {
    exact(value, [], 'input')
    return
  }
  if (operation === 'mcp.review-catalog') {
    const input = exact(value, ['providerId'], 'input')
    text(input.providerId, 'provider', 128)
    return
  }
  if (operation === 'models.list') {
    const input = exact(value, ['providerIds'], 'input')
    providerIds(input.providerIds)
    return
  }
  if (operation === 'tasks.list') {
    const input = exact(value, ['providerIds', 'nodeIds', 'cwd', 'searchTerm', 'cursor', 'limit'], 'input')
    providerIds(input.providerIds)
    nodeIds(input.nodeIds)
    if (input.cwd !== undefined) text(input.cwd, 'input.cwd')
    if (input.searchTerm !== undefined) text(input.searchTerm, 'input.searchTerm', 1024)
    if (input.cursor !== undefined) text(input.cursor, 'input.cursor', 512)
    if (
      input.limit !== undefined
      && (!Number.isInteger(input.limit) || (input.limit as number) < 1 || (input.limit as number) > 500)
    ) throw new Error('input.limit is invalid')
    return
  }
  if (operation === 'tasks.read') {
    const input = exact(value, ['session', 'limit', 'beforeCursor'], 'input')
    sessionRef(input.session)
    if (
      input.limit !== undefined
      && (!Number.isInteger(input.limit) || (input.limit as number) < 1 || (input.limit as number) > 200)
    ) throw new Error('input.limit is invalid')
    if (input.beforeCursor !== undefined) text(input.beforeCursor, 'input.beforeCursor', 512)
    return
  }
  if (operation === 'tasks.create') {
    const input = exact(value, ['model', 'cwd', 'settings'], 'input')
    if (input.settings !== undefined && !validCreationSettings(input.settings)) {
      throw new Error('Invalid creation settings')
    }
    modelRef(input.model)
    text(input.cwd, 'input.cwd')
    return
  }
  if (operation === 'agent-loop.create') {
    const input = exact(value, ['model', 'cwd', 'developerInstructions', 'effort'], 'input')
    modelRef(input.model)
    text(input.cwd, 'input.cwd')
    if (input.developerInstructions !== undefined) {
      text(input.developerInstructions, 'input.developerInstructions', 1_000_000)
    }
    if (input.effort !== undefined && !['low', 'medium', 'high', 'xhigh'].includes(String(input.effort))) {
      throw new Error('input.effort is invalid')
    }
    return
  }
  if (operation === 'agent-loop.lifecycle.read') {
    const input = exact(value, ['session', 'afterSequence'], 'input')
    sessionRef(input.session)
    if (!Number.isInteger(input.afterSequence) || (input.afterSequence as number) < 0) {
      throw new Error('input.afterSequence is invalid')
    }
    return
  }
  if (operation === 'agent-loop.v4.create') {
    const input = agentLoopV4Base(value, [
      'definition',
      'model',
      'cwd',
      'workspaceCategory',
      'developerInstructions',
      'effort',
    ])
    if (input.workspaceCategory !== undefined && input.workspaceCategory !== 'game') {
      throw new Error('invalid workspace category')
    }
    agentLoopDefinition(input.definition)
    modelRef(input.model)
    text(input.cwd, 'AgentLoop cwd')
    if (input.developerInstructions !== undefined) {
      text(input.developerInstructions, 'AgentLoop developerInstructions', 1_000_000)
    }
    if (input.effort !== undefined && !['low', 'medium', 'high', 'xhigh'].includes(String(input.effort))) {
      throw new Error('AgentLoop effort is invalid')
    }
    return
  }
  if (operation === 'agent-loop.v4.bind') {
    const input = agentLoopV4Base(value, ['task', 'definition'])
    text(input.task, 'AgentLoop task', 512)
    agentLoopDefinition(input.definition)
    return
  }
  if (operation === 'agent-loop.v4.send') {
    const input = agentLoopV4Base(value, ['task', 'binding', 'definition', 'message'])
    text(input.task, 'AgentLoop task', 512)
    agentLoopBinding(input.binding)
    agentLoopDefinition(input.definition)
    text(input.message, 'AgentLoop message', 1_000_000)
    return
  }
  if (operation === 'agent-loop.v4.approval.decide') {
    const input = agentLoopV4Base(value, ['task', 'binding', 'definition', 'turn', 'approvalId', 'decision'])
    text(input.task, 'AgentLoop task', 512)
    text(input.turn, 'AgentLoop turn', 512)
    text(input.approvalId, 'AgentLoop approvalId', 512)
    agentLoopBinding(input.binding)
    agentLoopDefinition(input.definition)
    if (!['approved', 'denied', 'cancelled'].includes(String(input.decision))) {
      throw new Error('AgentLoop approval decision is invalid')
    }
    return
  }
  if (operation === 'agent-loop.v4.introduction.request') {
    const input = agentLoopV4Base(value, ['task', 'binding', 'definition', 'participantId', 'memberId', 'runId'])
    text(input.task, 'AgentLoop task', 512)
    text(input.participantId, 'AgentLoop participantId', 512)
    text(input.memberId, 'AgentLoop memberId', 512)
    text(input.runId, 'AgentLoop runId', 512)
    agentLoopBinding(input.binding)
    agentLoopDefinition(input.definition)
    return
  }
  if (operation === 'agent-loop.v4.introduction.cancel') {
    const input = agentLoopV4Base(value, [
      'task',
      'binding',
      'definition',
      'requestOperationId',
      'participantId',
      'memberId',
      'runId',
    ])
    text(input.task, 'AgentLoop task', 512)
    text(input.requestOperationId, 'AgentLoop requestOperationId', 512)
    text(input.participantId, 'AgentLoop participantId', 512)
    text(input.memberId, 'AgentLoop memberId', 512)
    text(input.runId, 'AgentLoop runId', 512)
    agentLoopBinding(input.binding)
    agentLoopDefinition(input.definition)
    return
  }
  if (operation === 'agent-loop.v4.lifecycle.read') {
    const input = exact(
      value,
      ['scope', 'task', 'binding', 'definition', 'afterSequence'],
      'AgentLoop v4 lifecycle input',
    )
    agentLoopScope(input.scope)
    text(input.task, 'AgentLoop task', 512)
    agentLoopBinding(input.binding)
    agentLoopDefinition(input.definition)
    if (!Number.isInteger(input.afterSequence) || (input.afterSequence as number) < 0) {
      throw new Error('AgentLoop afterSequence is invalid')
    }
    return
  }
  if (operation === 'agent-loop.v4.session.resolve') {
    const input = exact(value, ['scope', 'task', 'binding', 'definition'], 'AgentLoop v4 Session resolution input')
    agentLoopScope(input.scope)
    text(input.task, 'AgentLoop task', 512)
    agentLoopBinding(input.binding)
    agentLoopDefinition(input.definition)
    return
  }
  if (operation === 'tasks.control') {
    if (isConfigureIdleModel(value) || isFastModeChange(value)) {
      sessionRef(value.session)
      return
    }
    const input = exact(value, ['action', 'session'], 'input')
    if (!['continue', 'fork', 'archive', 'restore', 'delete'].includes(String(input.action))) {
      throw new Error('input.action is invalid')
    }
    sessionRef(input.session)
    return
  }
  if (operation === 'turns.submit') {
    const input = exact(value, ['session', 'message'], 'input')
    sessionRef(input.session)
    text(input.message, 'input.message', 1_000_000)
    return
  }
  if (validQuestionAnswer(value)) {
    sessionRef(value.session)
    return
  }
  const input = exact(value, ['action', 'session', 'turnId', 'message'], 'input')
  if (input.action !== 'steer' && input.action !== 'interrupt') throw new Error('input.action is invalid')
  sessionRef(input.session)
  if (input.turnId !== undefined) text(input.turnId, 'input.turnId', 512)
  if (input.action === 'steer') text(input.message, 'input.message', 1_000_000)
  else if (input.message !== undefined) throw new Error('input.message is not valid for interrupt')
}

export function parseProviderBindingRequest(value: unknown, expectedToken: string): ProviderBindingRequest {
  const request = exact(value, ['requestId', 'token', 'operation', 'input', 'generation'], 'provider request')
  const requestId = text(request.requestId, 'provider request id', 96)
  if (!/^[a-zA-Z0-9-]+$/.test(requestId)) throw new Error('provider request id is invalid')
  if (request.token !== expectedToken) throw new Error('provider request is not authorized')
  if (typeof request.operation !== 'string' || !(OPERATIONS as readonly string[]).includes(request.operation)) {
    throw new Error('provider request operation is invalid')
  }
  const operation = request.operation as ProviderRpcOperation
  validateInput(operation, request.input)
  if (operation === 'mcp.review-catalog' && request.generation === undefined) {
    throw new Error('Provider generation required for review')
  }
  if (request.generation !== undefined) {
    text(request.generation, 'provider generation', 256)
    scopedProvider(operation, request.input)
  }
  return {
    requestId,
    token: expectedToken,
    operation,
    input: request.input,
    ...(typeof request.generation === 'string' ? { generation: request.generation } : {}),
  }
}

/** Extract one target from an already validated, closed Platform operation. */
function scopedProvider(operation: ProviderRpcOperation, value: unknown): string {
  const input = object(value, 'input')
  if (operation === 'models.list' && Array.isArray(input.providerIds) && input.providerIds.length === 1) {
    return text(input.providerIds[0], 'provider', 128)
  }
  if (operation === 'mcp.review-catalog') return text(input.providerId, 'provider', 128)
  if (operation === 'tasks.create') return text(object(input.model, 'model').providerId, 'provider', 128)
  if (['tasks.read', 'tasks.control', 'turns.submit', 'turns.control'].includes(operation)) {
    return text(object(input.session, 'session').providerId, 'provider', 128)
  }
  throw new Error('Operation lacks an exact provider target')
}

/** Dispatch only public Platform operations. App-server methods and raw payloads are never accepted. */
export async function handleProviderBindingRequest(
  fleet: ProviderFleet,
  request: ProviderBindingRequest,
  fence?: import('../renderer/platform/platform-service.js').CordisXPlatformMutationFence,
): Promise<unknown> {
  if (request.generation !== undefined) {
    const providerId = scopedProvider(request.operation, request.input)
    return await fleet.withExactProviderGeneration<unknown>(providerId, async adapter => {
      switch (request.operation) {
        case 'mcp.review-catalog':
          if (!adapter.reviewMcpCatalog) throw new Error('Tool review unavailable')
          return await adapter.reviewMcpCatalog({ providerId })
        case 'models.list':
          return await adapter.listModels({ providerIds: [providerId] })
        case 'tasks.read':
          return await adapter.readTask(request.input as Parameters<typeof adapter.readTask>[0])
        case 'tasks.create':
          return await adapter.createTask(request.input as Parameters<typeof adapter.createTask>[0], fence)
        case 'tasks.control':
          return await adapter.controlTask(request.input as Parameters<typeof adapter.controlTask>[0], fence)
        case 'turns.submit':
          return await adapter.submitTurn(request.input as Parameters<typeof adapter.submitTurn>[0], fence)
        case 'turns.control':
          return await adapter.controlTurn(request.input as Parameters<typeof adapter.controlTurn>[0], fence)
        default:
          throw new Error('Unsupported exact provider operation')
      }
    }, request.generation)
  }
  switch (request.operation) {
    case 'agent-loop.control':
      return await fleet.controlAgentLoop(request.input as Parameters<ProviderFleet['controlAgentLoop']>[0])
    case 'status':
      return fleet.status()
    case 'availability':
      return fleet.providerStatuses()
    case 'models.list':
      return await fleet.listModels(request.input as Parameters<ProviderFleet['listModels']>[0])
    case 'tasks.list':
      return await fleet.listTasks(request.input as Parameters<ProviderFleet['listTasks']>[0])
    case 'tasks.read':
      return await fleet.readTask(request.input as Parameters<ProviderFleet['readTask']>[0])
    case 'tasks.create':
      return await fleet.createTask(request.input as Parameters<ProviderFleet['createTask']>[0])
    case 'tasks.control':
      return await fleet.controlTask(request.input as Parameters<ProviderFleet['controlTask']>[0])
    case 'turns.submit':
      return await fleet.submitTurn(request.input as Parameters<ProviderFleet['submitTurn']>[0])
    case 'turns.control':
      return await fleet.controlTurn(request.input as Parameters<ProviderFleet['controlTurn']>[0])
    case 'agent-loop.create':
      return await fleet.createAgentLoopTask(request.input as Parameters<ProviderFleet['createAgentLoopTask']>[0])
    case 'agent-loop.lifecycle.read': {
      const input = request.input as { session: Parameters<ProviderFleet['readLifecycle']>[0]; afterSequence: number }
      return fleet.readLifecycle(input.session, input.afterSequence)
    }
    case 'agent-loop.v4.create':
      return await fleet.createAgentLoopV4(request.input as Parameters<ProviderFleet['createAgentLoopV4']>[0])
    case 'agent-loop.v4.bind':
      return await fleet.bindAgentLoopV4(request.input as Parameters<ProviderFleet['bindAgentLoopV4']>[0])
    case 'agent-loop.v4.send':
      return await fleet.sendAgentLoopV4(request.input as Parameters<ProviderFleet['sendAgentLoopV4']>[0])
    case 'agent-loop.v4.approval.decide':
      return await fleet.decideAgentLoopApprovalV4(
        request.input as Parameters<ProviderFleet['decideAgentLoopApprovalV4']>[0],
      )
    case 'agent-loop.v4.introduction.request':
      return await fleet.requestAgentLoopIntroductionV4(
        request.input as Parameters<ProviderFleet['requestAgentLoopIntroductionV4']>[0],
      )
    case 'agent-loop.v4.introduction.cancel':
      return await fleet.cancelAgentLoopIntroductionV4(
        request.input as Parameters<ProviderFleet['cancelAgentLoopIntroductionV4']>[0],
      )
    case 'agent-loop.v4.lifecycle.read':
      return fleet.readAgentLoopV4Lifecycle(request.input as Parameters<ProviderFleet['readAgentLoopV4Lifecycle']>[0])
    case 'agent-loop.v4.session.resolve':
      return fleet.resolveAgentLoopV4Session(request.input as Parameters<ProviderFleet['resolveAgentLoopV4Session']>[0])
  }
}
