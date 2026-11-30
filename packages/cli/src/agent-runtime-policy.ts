import type { AgentRuntimeCapability } from '@cordisx/protocol/agents/v1'
import { CORDISX_PERMISSION_POLICY_SCHEMA_V4, type CordisXPermissionPolicyV2 } from './permission-contracts.js'
import { sha256Hex } from './permission-model-v2.js'
import { normalizePermissionPolicyRecordV4 } from './permission-model-v4.js'

/** A policy covers one Session and, when present, one Host-verified task source. */
export function agentRuntimePolicyRecord(input: {
  readonly profileId: string
  readonly identity: { readonly source: string; readonly pluginId: string }
  readonly capability: AgentRuntimeCapability
  readonly sessionId: string
  readonly policy: CordisXPermissionPolicyV2
  readonly task?: unknown
  /** Stable task-command policy; live task and authority leases are still checked separately. */
  readonly taskPolicy?: { readonly kind: 'agent-task-command'; readonly commandId: string }
  readonly manifestScope?: unknown
}) {
  return normalizePermissionPolicyRecordV4({
    $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V4,
    schemaVersion: 4,
    key: {
      profileId: input.profileId,
      identity: input.identity,
      capability: input.capability,
      scope: { sessionIds: [input.sessionId] },
      securityFingerprint: `sha256:${
        sha256Hex(JSON.stringify({
          capability: input.capability,
          sessionId: input.sessionId,
          ...(input.task !== undefined
            ? { task: input.task, manifestScope: input.manifestScope }
            : input.taskPolicy !== undefined
            ? { taskPolicy: input.taskPolicy, manifestScope: input.manifestScope }
            : {}),
        }))
      }`,
    },
    policy: input.policy,
  })
}
