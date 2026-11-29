import { agentRuntimePolicyRecord } from '../agent-runtime-policy.js'
import { canonicalTaskJson } from '../agent-task-record.js'
import type { CordisXPermissionPolicyRecordV4 } from '../permission-contracts.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import {
  nativeSessionOwnerMatchesDefinition,
  nativeSessionOwnerTaskProvenance,
} from '../launcher/native-agent-session-rpc.js'
import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key))
const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value)

/** Verify durable task facts; the originating Host must separately hold its live resolver lease. */
export async function ownerAgentTaskOnce(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly identity: { readonly id: string; readonly source: string }
  readonly manifest: unknown
  readonly record: CordisXPermissionPolicyRecordV4
  readonly taskScope: unknown
  readonly current: () => boolean
}): Promise<boolean> {
  try {
    if (!input.current()) return false
    const outer = object(input.taskScope)
    if (!outer) return false
    const lease = outer.kind === 'host-agent-task-authority' && exact(outer, ['kind', 'lease'])
      ? object(outer.lease)
      : undefined
    const task = outer.kind === 'host-agent-task' ? outer : object(lease?.taskSource)
    if (
      !task || !exact(task, [
        '$schema',
        'contract',
        'schemaVersion',
        'kind',
        'owner',
        'operationId',
        'commandId',
        'sessionId',
        'definition',
        'taskRegistrationId',
        'connectionGeneration',
      ])
    ) return false
    const owner = object(task.owner), definition = object(task.definition)
    if (
      task.$schema
        !== 'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/agent-task-permission-source.v1.schema.json'
      || task.contract !== 'cordisx.agent-task-permission-source/v1' || task.schemaVersion !== 1
      || task.kind !== 'host-agent-task' || !owner || !exact(owner, ['pluginId', 'generation'])
      || owner.pluginId !== `${input.identity.source}:${input.identity.id}`
      || !Number.isSafeInteger(owner.generation) || Number(owner.generation) < 1
      || !id(task.operationId) || !id(task.commandId) || !id(task.sessionId) || !id(task.taskRegistrationId)
      || !Number.isSafeInteger(task.connectionGeneration) || Number(task.connectionGeneration) < 0
      || !definition || !exact(definition, ['agentId', 'revision']) || !id(definition.agentId)
      || !id(definition.revision)
    ) return false
    const sessionIds = input.record.key.scope.sessionIds
    if (!Array.isArray(sessionIds) || sessionIds.length !== 1 || !sessionIds[0]) return false
    const sessionId = sessionIds[0]
    const capability = input.record.key.capability
    if (outer.kind === 'host-agent-task') {
      if (capability !== 'approvals.request' || sessionId !== task.sessionId) return false
    } else {
      if (
        !lease
        || !exact(lease, [
          '$schema',
          'contract',
          'schemaVersion',
          'leaseId',
          'taskSource',
          'routingId',
          'registrationId',
          'requester',
          'authority',
        ])
        || lease.$schema
          !== 'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/agent-task-approval-authority-lease.v1.schema.json'
        || lease.contract !== 'cordisx.agent-task-approval-authority-lease/v1' || lease.schemaVersion !== 1
        || !id(lease.leaseId) || !id(lease.routingId) || !id(lease.registrationId) || capability !== 'approvals.answer'
      ) return false
      const requester = object(lease.requester), authority = object(lease.authority)
      const binding = (item: Record<string, unknown> | undefined) =>
        item !== undefined
        && exact(item, ['agentId', 'sessionId', 'agentGeneration', 'definition'])
        && id(item.agentId) && id(item.sessionId) && item.agentId === item.sessionId
        && Number.isSafeInteger(item.agentGeneration) && Number(item.agentGeneration) > 0
        && object(item.definition) !== undefined
      if (
        !binding(requester) || !binding(authority) || requester!.sessionId !== task.sessionId
        || canonicalTaskJson(requester!.definition) !== canonicalTaskJson(definition)
        || authority!.sessionId !== sessionId
        || !await nativeSessionOwnerMatchesDefinition({
          homeDir: input.homeDir,
          profileId: input.profileId,
          identity: { pluginId: input.identity.id, source: input.identity.source },
          sessionId,
          definition: authority!.definition,
        })
      ) return false
    }
    const manifest = normalizePluginManifest(input.manifest, input.identity.id)
    if (![12, 13, 16].includes(manifest.schemaVersion)) return false
    const declaration = manifest.capabilities.find(item => item.name === capability)
    if (!declaration || declaration.required !== false) return false
    const scope = declaration.scope as Record<string, unknown>
    const selector = object(capability === 'approvals.request' ? scope.task : scope.taskRequester)
    if (
      !selector || !exact(selector, ['kind', 'commandId'])
      || selector.kind !== 'agent-task-command' || selector.commandId !== task.commandId
    ) return false
    const expected = agentRuntimePolicyRecord({
      profileId: input.profileId,
      identity: { pluginId: input.identity.id, source: input.identity.source },
      capability: capability as 'approvals.request' | 'approvals.answer',
      sessionId,
      policy: 'ask',
      task,
      manifestScope: { schema: manifest.$schema, declaration },
    })
    if (!attachmentEqual(expected, input.record)) return false
    const durable = await nativeSessionOwnerTaskProvenance({
      homeDir: input.homeDir,
      profileId: input.profileId,
      identity: { pluginId: input.identity.id, source: input.identity.source },
      operationId: task.operationId,
      current: input.current,
    })
    return durable?.operationId === task.operationId && durable.sessionId === task.sessionId
      && durable.commandId === task.commandId && canonicalTaskJson(durable.definition) === canonicalTaskJson(definition)
      && input.current()
  } catch {
    return false
  }
}
