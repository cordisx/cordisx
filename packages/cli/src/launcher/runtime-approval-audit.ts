import type { ServiceApprovalSource } from './service-approval-registry.js'

export type RuntimeApprovalDecision = 'accept' | 'acceptForSession' | 'decline'
export interface RuntimeApprovalAuditInput {
  readonly id: string
  readonly threadId: string
  readonly turnId: string
  readonly method: string
  readonly source: ServiceApprovalSource
  readonly decision: RuntimeApprovalDecision
}
export interface RuntimeApprovalAuditReceipt {
  finish(outcome: 'submitted' | 'unknown' | 'not-dispatched'): Promise<void>
  settle(outcome: 'resolved' | 'cancelled'): Promise<void>
}
export interface RuntimeApprovalAudit {
  begin(input: RuntimeApprovalAuditInput): Promise<RuntimeApprovalAuditReceipt>
  recent(): Promise<readonly (RuntimeApprovalAuditInput & { readonly state: 'resolved' | 'cancelled' | 'unknown' })[]>
}
