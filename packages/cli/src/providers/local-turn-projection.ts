import type { CordisXTaskContentItem, CordisXTurnProjection } from '../contracts.js'
import {
  buildTimingFields,
  extractNormalizedUsage,
  extractRecordTiming,
  TurnTimingTracker,
} from '../local-history/transcript-telemetry.js'
import { extractStagedAttachmentRefFromPath } from '../launcher/attachment-preview.js'
import { extractMcpAppToolHint, isValidMcpAppResourceUri } from '../platform-mcp-apps.js'
import { formatToolCallText } from './tool-call-projection.js'

function extractExplicitMcpAppResourceUri(item: Record<string, unknown>): string | undefined {
  const fromMeta = (meta: unknown): string | undefined => {
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return undefined
    const record = meta as Record<string, unknown>
    const ui = record.ui
    if (ui !== null && typeof ui === 'object' && !Array.isArray(ui)) {
      const uri = (ui as Record<string, unknown>).resourceUri
      if (isValidMcpAppResourceUri(uri)) return uri
    }
    if (isValidMcpAppResourceUri(record['ui/resourceUri'])) return record['ui/resourceUri']
    return undefined
  }
  if (isValidMcpAppResourceUri(item.resourceUri)) return item.resourceUri
  const itemMetaUri = fromMeta(item._meta)
  if (itemMetaUri) return itemMetaUri
  if (item.result !== null && typeof item.result === 'object' && !Array.isArray(item.result)) {
    return fromMeta((item.result as Record<string, unknown>)._meta)
  }
  return undefined
}
function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function turnState(value: unknown): CordisXTurnProjection['state'] {
  return value === 'inProgress'
    ? 'in-progress'
    : value === 'completed'
    ? 'completed'
    : value === 'interrupted'
    ? 'interrupted'
    : value === 'failed'
    ? 'failed'
    : 'unknown'
}

const errorCodes = new Set([
  'contextWindowExceeded',
  'sessionBudgetExceeded',
  'usageLimitExceeded',
  'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
  'rateLimitExceeded',
  'flexUnavailable',
  'serverOverloaded',
  'modelNotFound',
  'policyCapacityUnavailable',
  'cyberPolicy',
  'bioPolicy',
  'misalignmentPolicyViolation',
  'tooManyDenials',
  'internalServerError',
  'unauthorized',
  'badRequest',
  'threadRollbackFailed',
  'sandboxError',
  'other',
  'inferenceHookDenied',
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
  'responseStreamDisconnected',
  'responseTooManyFailedAttempts',
  'activeTurnNotSteerable',
])

function nativeFailureCode(error: unknown): string | undefined {
  const info = object(error)?.codexErrorInfo
  if (typeof info === 'string') return errorCodes.has(info) ? info : undefined
  const fields = object(info)
  if (!fields) return undefined
  const keys = Object.keys(fields)
  if (keys.length !== 1 || !errorCodes.has(keys[0]!)) return undefined
  const code = keys[0]!
  const status = object(fields[code])?.httpStatusCode
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? code + ' (HTTP ' + status + ')'
    : code
}

function textFromUserInput(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined
  const text = value.flatMap(item => {
    const input = object(item)
    return input?.type === 'text' && typeof input.text === 'string' ? [input.text] : []
  }).join('\n')
  return text === '' ? undefined : text
}

type Activity = NonNullable<CordisXTaskContentItem['activity']>
const activity = (kind: Activity['kind'], state: Activity['state']): Activity => ({
  contract: 'cordisx.platform-history-activity/v1',
  schemaVersion: 1,
  kind,
  state,
})

function toolState(value: unknown): Activity['state'] {
  if (value === 'inProgress') return 'in-progress'
  if (value === 'completed' || value === 'failed' || value === 'declined') return value
  return 'unknown'
}

export function projectItem(value: unknown, fallback: number): CordisXTaskContentItem {
  const item = object(value)
  const id = string(item?.id) ?? `unknown-${fallback}`
  const timing = extractRecordTiming(item)
  switch (item?.type) {
    case 'userMessage': {
      const text = textFromUserInput(item.content)
      const clientId = typeof item.clientId === 'string' && /^[A-Za-z0-9._:-]{1,160}$/u.test(item.clientId)
        ? item.clientId
        : undefined
      const imageAttachments: NonNullable<CordisXTaskContentItem['imageAttachments']>[number][] = []
      const seenStagedKeys = new Set<string>()
      let images = 0
      if (Array.isArray(item.content)) {
        for (const entry of item.content) {
          const obj = object(entry)
          const type = typeof obj?.type === 'string' ? obj.type : undefined
          if (type === 'image' || type === 'localImage' || type === 'local_image' || type === 'input_image') {
            images += 1
            const staged = extractStagedAttachmentRefFromPath(string(obj?.path))
            if (staged) {
              const key = `${staged.stagedProfileId}/${staged.stagedId}`
              if (!seenStagedKeys.has(key)) {
                seenStagedKeys.add(key)
                imageAttachments.push({
                  id: `staged:${key}`,
                  stagedId: staged.stagedId,
                  stagedProfileId: staged.stagedProfileId,
                  alt: staged.alt,
                })
              }
            }
          }
        }
      }
      return {
        id,
        kind: 'user-message',
        ...(text === undefined ? {} : { text }),
        ...(clientId
          ? {
            inputAssociation: {
              contract: 'cordisx.platform-history-input-association/v1' as const,
              schemaVersion: 1 as const,
              inputId: clientId,
            },
          }
          : {}),
        ...(images ? { attachmentSummary: { images } } : {}),
        ...(imageAttachments.length > 0 ? { imageAttachments } : {}),
        ...timing,
      }
    }
    case 'agentMessage':
      return {
        id,
        kind: 'assistant-message',
        ...(typeof item.text === 'string' ? { text: item.text } : {}),
        ...timing,
      }
    case 'reasoning': {
      const parts = [
        ...(Array.isArray(item.summary) ? item.summary : []),
        ...(Array.isArray(item.content) ? item.content : []),
      ]
        .filter((entry): entry is string => typeof entry === 'string')
      return { id, kind: 'reasoning', ...(parts.length === 0 ? {} : { text: parts.join('\n') }), ...timing }
    }
    case 'contextCompaction':
    case 'ContextCompaction': {
      const summaryText = string(item.text) ?? string(item.summary) ?? string(item.message)
      const state = item.status !== undefined ? toolState(item.status) : 'unknown'
      return {
        id,
        kind: 'unknown',
        activity: activity('compaction', state),
        ...(summaryText !== undefined && summaryText.trim() !== '' ? { text: summaryText.trim() } : {}),
        ...timing,
      }
    }
    case 'mcpToolCall':
    case 'dynamicToolCall':
    case 'fileChange':
    case 'webSearch': {
      const name =
        [item.server, item.tool].filter(value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(value))
          .join(' / ') || item.type
      const state =
        typeof item.status === 'string' && ['inProgress', 'completed', 'failed', 'declined'].includes(item.status)
          ? item.status
          : undefined
      const explicitResourceUri = item.type === 'mcpToolCall' ? extractExplicitMcpAppResourceUri(item) : undefined
      const mcpApp = explicitResourceUri
        ? extractMcpAppToolHint({
          serverName: item.server,
          toolName: item.tool,
          resourceUri: explicitResourceUri,
          arguments: item.arguments,
          result: item.result,
        })
        : undefined
      const toolArgs = item.type === 'fileChange'
        ? (item.changes ?? (
          item.path !== undefined || item.diff !== undefined || item.patch !== undefined
            ? {
              ...(item.path !== undefined ? { path: item.path } : {}),
              ...(item.diff !== undefined ? { diff: item.diff } : {}),
              ...(item.patch !== undefined ? { patch: item.patch } : {}),
            }
            : item.arguments ?? item.input
        ))
        : item.type === 'webSearch'
        ? (item.query !== undefined || item.queries !== undefined || item.action !== undefined
          ? {
            ...(item.query !== undefined ? { query: item.query } : {}),
            ...(item.queries !== undefined ? { queries: item.queries } : {}),
            ...(item.action !== undefined ? { action: item.action } : {}),
          }
          : item.arguments ?? item.input)
        : (item.arguments ?? item.input)
      const toolOutput = item.result ?? item.output ?? item.contentItems ?? item.results ?? item.error
      const detailText = formatToolCallText({ arguments: toolArgs, output: toolOutput })
      return {
        id,
        kind: 'tool',
        text: detailText ?? [name, state].filter(Boolean).join(' · '),
        activity: { ...activity('tool', toolState(state)), name },
        ...(mcpApp ? { mcpApp } : {}),
        ...timing,
      }
    }
    case 'commandExecution': {
      const command = typeof item.command === 'string'
        ? item.command
        : Array.isArray(item.command)
        ? item.command.map(String).join(' ')
        : undefined
      const workdir = string(item.cwd) ?? string(item.workdir)
      const cmdArgs = command !== undefined && workdir !== undefined
        ? { cmd: command, workdir }
        : command !== undefined
        ? command
        : workdir !== undefined
        ? { workdir }
        : undefined
      const detailText = formatToolCallText({
        arguments: cmdArgs,
        output: typeof item.aggregatedOutput === 'string'
          ? item.aggregatedOutput
          : item.output,
      })
      return {
        id,
        kind: 'tool',
        activity: {
          ...activity('tool', toolState(item.status)),
          name: 'commandExecution',
          ...(typeof item.exitCode === 'number' && Number.isInteger(item.exitCode)
              && item.exitCode >= -2147483648 && item.exitCode <= 2147483647
            ? { exitCode: item.exitCode }
            : {}),
        },
        ...(detailText !== undefined ? { text: detailText } : {}),
        ...timing,
      }
    }
    default:
      return { id, kind: 'unknown', ...timing }
  }
}

export function projectTurns(
  value: unknown,
  streams: (turn: string) => ReadonlyMap<string, string> | undefined = () => undefined,
): readonly CordisXTurnProjection[] {
  if (!Array.isArray(value)) return []
  return value.map((turnValue, index): CordisXTurnProjection => {
    const turn = object(turnValue)
    const items = Array.isArray(turn?.items) ? turn.items.map(projectItem) : []
    const id = string(turn?.id) ?? `unknown-${index}`
    const state = turnState(turn?.status)
    if (state === 'in-progress') {
      for (const [itemId, partial] of streams(id) ?? []) {
        const existing = items.findIndex(item => item.id === itemId)
        if (existing < 0) items.push({ id: itemId, kind: 'assistant-message', text: partial })
        else if (
          items[existing]?.kind === 'assistant-message' && partial.startsWith(items[existing]?.text ?? '')
        ) items[existing] = { ...items[existing]!, id: itemId, kind: 'assistant-message', text: partial }
      }
    }
    if (state === 'failed' && object(turn?.error)) {
      let errorId = 'turn-error'
      const ids = new Set(items.map(item => item.id))
      while (ids.has(errorId)) errorId += '-'
      const code = nativeFailureCode(turn?.error)
      items.push({
        id: errorId,
        kind: 'unknown',
        activity: activity('error', 'failed'),
        ...(code ? { text: code } : {}),
      })
    }
    const explicitTiming = extractRecordTiming(turn)
    const itemTracker = new TurnTimingTracker()
    for (const item of items) {
      itemTracker.record(item.startedAt)
      itemTracker.record(item.completedAt)
    }
    const derivedTiming = itemTracker.finalize()
    const timing = buildTimingFields(
      explicitTiming.startedAt ?? derivedTiming.startedAt,
      explicitTiming.completedAt ?? derivedTiming.completedAt,
      explicitTiming.durationMs ?? derivedTiming.durationMs,
    )
    const usage = extractNormalizedUsage(turn?.usage ?? turn?.tokenUsage ?? turn?.token_usage)
    return {
      id,
      state,
      items,
      ...timing,
      ...(usage ? { usage } : {}),
    }
  })
}
