import { expect, it, vi } from 'vitest'
import { canonicalTaskJson } from '../packages/cli/src/agent-task-record.js'
import type { AgentTaskRecord } from '../packages/cli/src/agent-task-record.js'
import type { AgentTaskCreateRequest } from '@cordisx/protocol/agent-task/v1'
import { validateOwnerTaskApproval } from '../packages/cli/src/renderer/agent-task-owner-approval.js'

it('accepts a live task approval only after its owner verifies the exact durable source', async () => {
  const request = {
    operationId: 'op',
    definition: { agentId: 'worker', revision: 'r1' },
    text: 'private',
    tool: { commandId: 'send', scope: {} },
  } as unknown as AgentTaskCreateRequest
  const record = {
    operationId: 'op',
    sessionId: 'session',
    messageId: 'message',
    context: { cwd: '/fixture' },
    fingerprint: canonicalTaskJson(request),
    bindingPolicy: 'required',
    phase: 'approval-installing',
  } as AgentTaskRecord
  const source = {
    operationId: 'op',
    sessionId: 'session',
    commandId: 'send',
    definition: { agentId: 'worker', revision: 'r1' },
  }
  const load = vi.fn(async () => record)
  const taskProvenance = vi.fn(async () => source as typeof source | null)
  const client = { store: { load }, taskProvenance }
  expect(await validateOwnerTaskApproval(client, request, record, 'install')).toBe(true)
  taskProvenance.mockResolvedValueOnce({ ...source, commandId: 'other' })
  expect(await validateOwnerTaskApproval(client, request, record, 'use')).toBe(false)
  taskProvenance.mockResolvedValueOnce(null)
  expect(await validateOwnerTaskApproval(client, request, record, 'use')).toBe(false)
  expect(await validateOwnerTaskApproval(client, { ...request, text: 'changed' }, record, 'use')).toBe(false)
})
