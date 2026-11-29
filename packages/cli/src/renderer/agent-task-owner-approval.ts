import type { AgentTaskCreateRequest } from '@cordisx/protocol/agent-task/v1'
import { type AgentTaskRecord, canonicalTaskJson, type NativeAgentTaskProvenance } from '../agent-task-record.js'

/** The live resolver still owns its lease; the service independently verifies its durable task source. */
export async function validateOwnerTaskApproval(
  client: {
    readonly store: { load(operationId: string): Promise<AgentTaskRecord | undefined> }
    taskProvenance(operationId: string, stage: 'install' | 'use'): Promise<NativeAgentTaskProvenance | null>
  },
  request: AgentTaskCreateRequest,
  record: AgentTaskRecord,
  stage: 'install' | 'use',
): Promise<boolean> {
  const saved = await client.store.load(record.operationId)
  if (
    saved?.bindingPolicy !== 'required' || stage !== 'use' && saved.phase !== 'approval-installing'
    || saved.sessionId !== record.sessionId || saved.fingerprint !== canonicalTaskJson(request)
  ) return false
  const source = await client.taskProvenance(record.operationId, stage)
  return source?.operationId === record.operationId && source.sessionId === record.sessionId
    && source.commandId === request.tool.commandId
    && canonicalTaskJson(source.definition) === canonicalTaskJson(request.definition)
}
