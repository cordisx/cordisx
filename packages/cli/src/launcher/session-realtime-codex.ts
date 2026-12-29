import type {
  CordisXTaskStreamDeltaChannel,
  CordisXTaskStreamItemType,
  CordisXTaskStreamMessageRole,
  CordisXTaskStreamSessionStatus,
  CordisXTaskStreamTurnStatus,
} from '../platform-task-stream.js'

export const MAX_ITEM_TEXT_CHARS = 256 * 1024

export const APPROVAL_REQUEST_METHODS = new Set([
  'approval/requested',
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
])

export function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

export function classifyCodexDeltaChannel(method: string): CordisXTaskStreamDeltaChannel | undefined {
  if (method === 'item/agentMessage/delta') return 'text'
  if (/^item\/reasoning\/.*delta$/iu.test(method)) return 'reasoning'
  if (/^item\/[^/]+\/outputdelta$/iu.test(method)) return 'tool-output'
  if (/^item\/[^/]+\/inputdelta$/iu.test(method)) return 'tool-input'
  return undefined
}

export function extractCodexDeltaText(params: Record<string, unknown>): string | undefined {
  if (typeof params.delta === 'string') return params.delta
  if (typeof params.text === 'string') return params.text
  if (typeof params.chunk === 'string') return params.chunk
  const deltaObj = asObject(params.delta)
  if (typeof deltaObj?.text === 'string') return deltaObj.text
  return undefined
}

export function extractCodexItemType(rawType: unknown): CordisXTaskStreamItemType {
  if (typeof rawType !== 'string') return 'tool'
  const normalized = rawType.trim().toLowerCase().replace(/[-_]/gu, '')
  if (
    normalized === 'agentmessage'
    || normalized === 'assistantmessage'
    || normalized === 'usermessage'
    || normalized === 'message'
  ) {
    return 'message'
  }
  if (normalized === 'reasoning' || normalized === 'thinking' || normalized === 'thought') {
    return 'reasoning'
  }
  return 'tool'
}

/** Resolve `'user' | 'assistant'` role from Codex `userMessage` / `agentMessage` / `message` items. */
export function extractCodexItemRole(item: Record<string, unknown>): CordisXTaskStreamMessageRole | undefined {
  if (typeof item.type !== 'string') return undefined
  const normalizedType = item.type.trim().toLowerCase().replace(/[-_]/gu, '')
  if (normalizedType === 'usermessage') return 'user'
  if (normalizedType === 'agentmessage' || normalizedType === 'assistantmessage') return 'assistant'
  if (normalizedType === 'message') {
    const rawRole = typeof item.role === 'string' ? item.role.trim().toLowerCase() : ''
    if (rawRole === 'user') return 'user'
    if (rawRole === 'assistant' || rawRole === 'agent') return 'assistant'
  }
  return undefined
}

export function extractCodexItemText(item: Record<string, unknown>): string | undefined {
  if (typeof item.text === 'string') return item.text.slice(0, MAX_ITEM_TEXT_CHARS)
  if (typeof item.summary === 'string') return item.summary.slice(0, MAX_ITEM_TEXT_CHARS)
  if (typeof item.output === 'string') return item.output.slice(0, MAX_ITEM_TEXT_CHARS)
  if (typeof item.content === 'string') return item.content.slice(0, MAX_ITEM_TEXT_CHARS)
  if (Array.isArray(item.content)) {
    const parts: string[] = []
    for (const part of item.content) {
      if (typeof part === 'string') {
        parts.push(part)
        continue
      }
      const obj = asObject(part)
      if (!obj) continue
      const partType = typeof obj.type === 'string' ? obj.type.toLowerCase() : undefined
      if (
        (partType === undefined
          || partType === 'text'
          || partType === 'input_text'
          || partType === 'output_text'
          || partType === 'summary_text')
        && typeof obj.text === 'string'
      ) {
        parts.push(obj.text)
      }
    }
    if (parts.length > 0) {
      const sep = extractCodexItemRole(item) === 'user' ? '\n' : ''
      return parts.join(sep).slice(0, MAX_ITEM_TEXT_CHARS)
    }
  }
  return undefined
}

export function extractCodexToolName(item: Record<string, unknown>): string | undefined {
  return asNonEmptyString(item.toolName)
    ?? asNonEmptyString(item.tool)
    ?? asNonEmptyString(item.name)
    ?? (item.type === 'commandExecution' ? 'commandExecution' : undefined)
    ?? (item.type === 'fileChange' ? 'fileChange' : undefined)
    ?? asNonEmptyString(item.type)
}

export function normalizeTurnStatus(rawStatus: unknown): CordisXTaskStreamTurnStatus {
  const status = typeof rawStatus === 'string' ? rawStatus.toLowerCase() : ''
  if (status === 'failed' || status === 'error') return 'failed'
  if (status === 'interrupted' || status === 'cancelled' || status === 'canceled') return 'interrupted'
  if (status === 'inprogress' || status === 'in-progress' || status === 'running' || status === 'active') {
    return 'running'
  }
  if (status === 'awaiting-approval' || status === 'awaitingapproval' || status === 'waitingapproval') {
    return 'awaiting-approval'
  }
  if (status === 'idle') return 'idle'
  return 'completed'
}

export function mapThreadStatus(rawStatus: unknown): CordisXTaskStreamSessionStatus | undefined {
  const statusObj = asObject(rawStatus)
  const raw = typeof rawStatus === 'string'
    ? rawStatus
    : asNonEmptyString(statusObj?.type) ?? asNonEmptyString(statusObj?.status)
  if (!raw) return undefined
  const lower = raw.toLowerCase()
  if (lower === 'active' || lower === 'running' || lower === 'inprogress' || lower === 'in-progress') {
    return 'running'
  }
  if (lower === 'idle' || lower === 'notloaded' || lower === 'completed' || lower === 'closed') {
    return 'idle'
  }
  if (lower === 'awaitingapproval' || lower === 'awaiting-approval' || lower === 'waitingapproval') {
    return 'awaiting-approval'
  }
  if (lower === 'error' || lower === 'failed') return 'error'
  return undefined
}

export function turnStatusToSessionStatus(status: CordisXTaskStreamTurnStatus): CordisXTaskStreamSessionStatus {
  if (status === 'running') return 'running'
  if (status === 'awaiting-approval') return 'awaiting-approval'
  if (status === 'failed') return 'error'
  return 'idle'
}
