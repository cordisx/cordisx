import { createHash, randomUUID } from 'node:crypto'
import { appendFile, chmod, mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { PaneActivityLogConfig } from '../config/layered-config-pane-observability.js'
import { sanitizeAndRedactActivityInput } from './redaction.js'
import { assertContainedStoragePath } from './storage-paths.js'
import type {
  PaneActivityBounds,
  PaneActivityEvent,
  PaneActivityEventInput,
  PaneActivityPaneSummary,
  PaneActivityQuery,
  PaneActivityQueryResult,
  PaneActivitySummary,
} from './types.js'

const DAILY_LOG_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.jsonl$/u
const RELATIVE_DURATION_PATTERN = /^(\d+)\s*([smhd])$/iu
const DEFAULT_QUERY_LIMIT = 50
const MAX_QUERY_LIMIT = 500
const CONVERSATIONS_INDEX_SUBDIR = 'conversations'

const NAVIGATION_ACTIONS = new Set([
  'navigate',
  'goto',
  'back',
  'forward',
  'reload',
  'tab_create',
  'tab_activate',
  'tab_close',
  'pane_open',
  'pane_switch',
  'pane_close',
  'pane.open',
  'pane.select',
  'pane.switch',
  'pane.close',
  'window_select',
])

const CLICK_INTERACT_ACTIONS = new Set([
  'click',
  'hover',
  'scroll',
  'press_key',
  'presskey',
  'insert_text',
  'inserttext',
  'type_text',
  'type',
  'interact',
])

const REVIEW_COMMENT_ACTIONS = new Set([
  'inspect',
  'inspect_point',
  'review_comment',
  'pane.review_comment',
  'review_annotate',
  'comment',
  'screenshot',
])

const CONSOLE_ERROR_ACTIONS = new Set([
  'console_error',
  'page_error',
  'runtime_error',
  'error',
])

/** Parse an ISO timestamp or relative duration (`10m`, `1h`, `24h`, `7d`) into an epoch ms timestamp. */
export function parseSinceTimestamp(since: string | undefined, nowMs = Date.now()): number | undefined {
  if (!since) return undefined
  const trimmed = since.trim()
  if (!trimmed) return undefined
  const rel = RELATIVE_DURATION_PATTERN.exec(trimmed)
  if (rel) {
    const amount = Number(rel[1])
    if (!Number.isFinite(amount) || amount <= 0) return undefined
    const unit = rel[2]!.toLowerCase()
    const multiplierMs = unit === 's'
      ? 1000
      : unit === 'm'
      ? 60_000
      : unit === 'h'
      ? 3_600_000
      : 86_400_000
    return nowMs - amount * multiplierMs
  }
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

function normalizeBounds(bounds: PaneActivityBounds | undefined): PaneActivityBounds | undefined {
  if (!bounds) return undefined
  const { x, y, width, height } = bounds
  if (![x, y, width, height].every(n => typeof n === 'number' && Number.isFinite(n))) return undefined
  return Object.freeze({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) })
}

function shouldCaptureAction(action: string, config: PaneActivityLogConfig): boolean {
  if (!config.enabled) return false
  const normalized = action.trim().toLowerCase()
  if (NAVIGATION_ACTIONS.has(normalized)) return config.captureNavigation
  if (CLICK_INTERACT_ACTIONS.has(normalized)) return config.captureClicks
  if (REVIEW_COMMENT_ACTIONS.has(normalized)) return config.captureReviewComments
  if (CONSOLE_ERROR_ACTIONS.has(normalized)) return config.captureConsoleErrors
  return true
}

function conversationIndexFileName(conversationId: string): string {
  const safePrefix = conversationId
    .replace(/[^A-Za-z0-9_-]/gu, '_')
    .slice(0, 32)
    .replace(/^_+|_+$/gu, '') || 'conv'
  const digest = createHash('sha256').update(conversationId).digest('hex').slice(0, 16)
  return `${safePrefix}-${digest}.jsonl`
}

function dateBucketFromIso(iso: string): string {
  const parsed = new Date(iso)
  const valid = Number.isNaN(parsed.getTime()) ? new Date() : parsed
  return valid.toISOString().slice(0, 10)
}

function parseJsonlEvents(raw: string): PaneActivityEvent[] {
  const events: PaneActivityEvent[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as Partial<PaneActivityEvent>
      if (
        parsed
        && typeof parsed.id === 'string'
        && typeof parsed.ts === 'string'
        && typeof parsed.paneId === 'string'
        && typeof parsed.paneType === 'string'
        && typeof parsed.action === 'string'
        && typeof parsed.summary === 'string'
      ) {
        events.push(parsed as PaneActivityEvent)
      }
    } catch {
      // Skip malformed/partial line safely.
    }
  }
  return events
}

/**
 * Daily + conversation-indexed JSONL store for AI-perceivable UI/sidebar user activity events.
 * Automatically redacts sensitive secrets/inputs and enforces retention days and storage size budgets.
 */
export class PaneActivityStore {
  private writeQueue: Promise<void> = Promise.resolve()
  private writesSincePrune = 0

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * Append a structured `PaneActivityEvent` into `<logsDir>/YYYY-MM-DD.jsonl` and
   * `<logsDir>/conversations/<indexed>.jsonl` when `conversationId` is set.
   */
  async record(
    logsDir: string,
    input: PaneActivityEventInput,
    config: PaneActivityLogConfig,
    options: { readonly now?: Date } = {},
  ): Promise<
    { readonly recorded: true; readonly event: PaneActivityEvent } | {
      readonly recorded: false
      readonly reason: 'disabled' | 'filtered'
    }
  > {
    if (!config.enabled) return { recorded: false, reason: 'disabled' }
    const action = input.action.trim().slice(0, 80)
    if (!action || !shouldCaptureAction(action, config)) {
      return { recorded: false, reason: 'filtered' }
    }

    const sanitized = sanitizeAndRedactActivityInput(input, {
      redactSensitiveInputs: config.redactSensitiveInputs,
    })

    const now = options.now ?? new Date()
    const rawTs = sanitized.ts && Number.isFinite(Date.parse(sanitized.ts))
      ? new Date(sanitized.ts).toISOString()
      : now.toISOString()
    const conversationId = typeof sanitized.conversationId === 'string' && sanitized.conversationId.trim()
      ? sanitized.conversationId.trim().slice(0, 160)
      : undefined
    const targetNodeId = typeof sanitized.targetNodeId === 'string' && sanitized.targetNodeId.trim()
      ? sanitized.targetNodeId.trim().slice(0, 160)
      : undefined
    const recordingId = typeof sanitized.recordingId === 'string' && sanitized.recordingId.trim()
      ? sanitized.recordingId.trim().slice(0, 128)
      : undefined
    const accountId = typeof sanitized.accountId === 'string' && sanitized.accountId.trim()
      ? sanitized.accountId.trim().slice(0, 128)
      : undefined
    const bounds = normalizeBounds(sanitized.bounds)

    const event: PaneActivityEvent = Object.freeze({
      id: `pae_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
      ts: rawTs,
      ...(conversationId ? { conversationId } : {}),
      paneId: sanitized.paneId.trim().slice(0, 160),
      paneType: sanitized.paneType.trim().slice(0, 80),
      ...(targetNodeId ? { targetNodeId } : {}),
      action,
      summary: sanitized.summary,
      ...(sanitized.url ? { url: sanitized.url } : {}),
      ...(sanitized.targetLabel ? { targetLabel: sanitized.targetLabel } : {}),
      ...(sanitized.selector ? { selector: sanitized.selector } : {}),
      ...(bounds ? { bounds } : {}),
      ...(recordingId ? { recordingId } : {}),
      ...(accountId ? { accountId } : {}),
      ...(sanitized.metadata && Object.keys(sanitized.metadata).length > 0 ? { metadata: sanitized.metadata } : {}),
    })

    const serializedLine = `${JSON.stringify(event)}\n`
    const dailyFile = assertContainedStoragePath(logsDir, `${dateBucketFromIso(rawTs)}.jsonl`)
    const convFile = conversationId
      ? assertContainedStoragePath(logsDir, CONVERSATIONS_INDEX_SUBDIR, conversationIndexFileName(conversationId))
      : undefined

    await this.serialized(async () => {
      await mkdir(logsDir, { recursive: true, mode: 0o700 })
      await appendFile(dailyFile, serializedLine, { encoding: 'utf8', mode: 0o600 })
      await chmod(dailyFile, 0o600).catch(() => undefined)
      if (convFile) {
        await mkdir(path.dirname(convFile), { recursive: true, mode: 0o700 })
        await appendFile(convFile, serializedLine, { encoding: 'utf8', mode: 0o600 })
        await chmod(convFile, 0o600).catch(() => undefined)
      }
      this.writesSincePrune += 1
      if (this.writesSincePrune >= 50) {
        this.writesSincePrune = 0
        await this.pruneUnlocked(logsDir, config, now.getTime())
      }
    })

    return { recorded: true, event }
  }

  /** Query chronological activity events matching optional conversation, pane, action, and `since` filters. */
  async query(
    logsDir: string,
    query: PaneActivityQuery = {},
    options: { readonly nowMs?: number } = {},
  ): Promise<PaneActivityQueryResult> {
    const nowMs = options.nowMs ?? Date.now()
    const sinceMs = parseSinceTimestamp(query.since, nowMs)
    const sinceIso = sinceMs !== undefined ? new Date(sinceMs).toISOString() : undefined
    const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, Math.floor(query.limit ?? DEFAULT_QUERY_LIMIT)))

    let rawEvents: PaneActivityEvent[] = []
    if (query.conversationId?.trim()) {
      const convId = query.conversationId.trim()
      const convFile = assertContainedStoragePath(
        logsDir,
        CONVERSATIONS_INDEX_SUBDIR,
        conversationIndexFileName(convId),
      )
      const content = await readFile(convFile, 'utf8').catch(() => undefined)
      if (content !== undefined) {
        rawEvents = parseJsonlEvents(content)
      }
    } else {
      const entries = await readdir(logsDir, { withFileTypes: true }).catch(() => [])
      const dailyFiles = entries
        .filter(entry => entry.isFile() && DAILY_LOG_FILE_PATTERN.test(entry.name))
        .map(entry => entry.name)
        .sort()
      const minDateStr = sinceMs !== undefined ? new Date(sinceMs).toISOString().slice(0, 10) : undefined
      for (const fileName of dailyFiles) {
        const dateStr = fileName.slice(0, 10)
        if (minDateStr && dateStr < minDateStr) continue
        const filePath = assertContainedStoragePath(logsDir, fileName)
        const content = await readFile(filePath, 'utf8').catch(() => undefined)
        if (content) rawEvents.push(...parseJsonlEvents(content))
      }
    }

    const filtered = rawEvents.filter(event => {
      if (query.conversationId?.trim() && event.conversationId !== query.conversationId.trim()) return false
      if (query.paneId?.trim() && event.paneId !== query.paneId.trim()) return false
      if (query.paneType?.trim() && event.paneType !== query.paneType.trim()) return false
      if (query.targetNodeId?.trim() && event.targetNodeId !== query.targetNodeId.trim()) return false
      if (query.action?.trim() && event.action.toLowerCase() !== query.action.trim().toLowerCase()) return false
      if (sinceMs !== undefined) {
        const eventMs = Date.parse(event.ts)
        if (!Number.isFinite(eventMs) || eventMs < sinceMs) return false
      }
      return true
    })

    filtered.sort((a, b) => a.ts.localeCompare(b.ts))
    const total = filtered.length
    const events = total > limit ? filtered.slice(total - limit) : filtered
    return {
      events: Object.freeze(events),
      total,
      ...(sinceIso ? { sinceIso } : {}),
    }
  }

  /** Build a compact, AI-ready summary (structured JSON + markdown) of recent sidebar user actions. */
  async summarize(
    logsDir: string,
    query: PaneActivityQuery = {},
    options: { readonly nowMs?: number } = {},
  ): Promise<PaneActivitySummary> {
    const result = await this.query(logsDir, { ...query, limit: query.limit ?? 200 }, options)
    return buildPaneActivitySummary(result.events, {
      conversationId: query.conversationId,
      sinceIso: result.sinceIso,
    })
  }

  /** Prune expired daily/conversation JSONL logs according to `retentionDays` and `maxStorageMb`. */
  async prune(
    logsDir: string,
    config: Pick<PaneActivityLogConfig, 'retentionDays' | 'maxStorageMb'>,
    options: { readonly nowMs?: number } = {},
  ): Promise<{ readonly removedFiles: number; readonly freedBytes: number }> {
    return await this.serialized(() => this.pruneUnlocked(logsDir, config, options.nowMs ?? Date.now()))
  }

  private async pruneUnlocked(
    logsDir: string,
    config: Pick<PaneActivityLogConfig, 'retentionDays' | 'maxStorageMb'>,
    nowMs: number,
  ): Promise<{ readonly removedFiles: number; readonly freedBytes: number }> {
    const cutoffMs = nowMs - Math.max(1, config.retentionDays) * 86_400_000
    const cutoffDate = new Date(cutoffMs).toISOString().slice(0, 10)
    const maxBytes = Math.max(1, config.maxStorageMb) * 1024 * 1024

    let removedFiles = 0
    let freedBytes = 0

    interface TrackedFile {
      readonly filePath: string
      readonly mtimeMs: number
      readonly size: number
      readonly expired: boolean
    }
    const files: TrackedFile[] = []

    const rootEntries = await readdir(logsDir, { withFileTypes: true }).catch(() => [])
    for (const entry of rootEntries) {
      if (!entry.isFile() || !DAILY_LOG_FILE_PATTERN.test(entry.name)) continue
      const filePath = assertContainedStoragePath(logsDir, entry.name)
      const info = await stat(filePath).catch(() => undefined)
      if (!info) continue
      const dateStr = entry.name.slice(0, 10)
      files.push({
        filePath,
        mtimeMs: info.mtimeMs,
        size: info.size,
        expired: dateStr < cutoffDate,
      })
    }

    const convDir = assertContainedStoragePath(logsDir, CONVERSATIONS_INDEX_SUBDIR)
    const convEntries = await readdir(convDir, { withFileTypes: true }).catch(() => [])
    for (const entry of convEntries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      const filePath = assertContainedStoragePath(convDir, entry.name)
      const info = await stat(filePath).catch(() => undefined)
      if (!info) continue
      files.push({
        filePath,
        mtimeMs: info.mtimeMs,
        size: info.size,
        expired: info.mtimeMs < cutoffMs,
      })
    }

    const remaining: TrackedFile[] = []
    for (const item of files) {
      if (item.expired) {
        await unlink(item.filePath).catch(() => undefined)
        removedFiles += 1
        freedBytes += item.size
      } else {
        remaining.push(item)
      }
    }

    let totalBytes = remaining.reduce((sum, f) => sum + f.size, 0)
    if (totalBytes > maxBytes) {
      remaining.sort((a, b) => a.mtimeMs - b.mtimeMs)
      for (const item of remaining) {
        if (totalBytes <= maxBytes) break
        await unlink(item.filePath).catch(() => undefined)
        totalBytes -= item.size
        removedFiles += 1
        freedBytes += item.size
      }
    }

    return { removedFiles, freedBytes }
  }
}

/** Pure formatter turning chronological `PaneActivityEvent` records into an AI-ready narrative & markdown digest. */
export function buildPaneActivitySummary(
  events: readonly PaneActivityEvent[],
  context: { readonly conversationId?: string | undefined; readonly sinceIso?: string | undefined } = {},
): PaneActivitySummary {
  if (events.length === 0) {
    const narrative = context.conversationId
      ? `No recorded sidebar user actions found for conversation ${context.conversationId}.`
      : 'No recorded sidebar user actions found.'
    return Object.freeze({
      ...(context.conversationId ? { conversationId: context.conversationId } : {}),
      ...(context.sinceIso ? { sinceIso: context.sinceIso } : {}),
      totalEvents: 0,
      panes: Object.freeze([]),
      reviewComments: Object.freeze([]),
      consoleErrors: Object.freeze([]),
      visitedUrls: Object.freeze([]),
      recordingIds: Object.freeze([]),
      narrative,
      markdown: `### Sidebar User Activity\n\n${narrative}\n`,
    })
  }

  const paneGroups = new Map<
    string,
    {
      paneId: string
      paneType: string
      eventCount: number
      lastUrl?: string
      actions: Record<string, number>
      recentHighlights: string[]
      recordingIds: Set<string>
    }
  >()
  const visitedUrls = new Set<string>()
  const reviewComments: string[] = []
  const consoleErrors: string[] = []
  const allRecordingIds = new Set<string>()

  for (const event of events) {
    const key = `${event.paneType}:${event.paneId}`
    let group = paneGroups.get(key)
    if (!group) {
      group = {
        paneId: event.paneId,
        paneType: event.paneType,
        eventCount: 0,
        actions: {},
        recentHighlights: [],
        recordingIds: new Set<string>(),
      }
      paneGroups.set(key, group)
    }
    group.eventCount += 1
    group.actions[event.action] = (group.actions[event.action] ?? 0) + 1
    if (event.url) {
      group.lastUrl = event.url
      visitedUrls.add(event.url)
    }
    if (event.recordingId) {
      group.recordingIds.add(event.recordingId)
      allRecordingIds.add(event.recordingId)
    }
    const targetSuffix = event.targetLabel ? ` [${event.targetLabel}]` : event.selector ? ` (${event.selector})` : ''
    const highlight = `[${event.ts.slice(11, 19)}] ${event.action}: ${event.summary}${targetSuffix}`
    group.recentHighlights.push(highlight)
    if (group.recentHighlights.length > 8) group.recentHighlights.shift()

    const lowerAction = event.action.toLowerCase()
    if (REVIEW_COMMENT_ACTIONS.has(lowerAction)) {
      reviewComments.push(`${event.summary}${targetSuffix}`)
    }
    if (CONSOLE_ERROR_ACTIONS.has(lowerAction)) {
      consoleErrors.push(event.summary)
    }
  }

  const panes: PaneActivityPaneSummary[] = [...paneGroups.values()].map(group =>
    Object.freeze({
      paneId: group.paneId,
      paneType: group.paneType,
      eventCount: group.eventCount,
      ...(group.lastUrl ? { lastUrl: group.lastUrl } : {}),
      actions: Object.freeze({ ...group.actions }),
      recentHighlights: Object.freeze([...group.recentHighlights]),
      recordingIds: Object.freeze([...group.recordingIds]),
    })
  )

  const firstEventAt = events[0]!.ts
  const lastEventAt = events[events.length - 1]!.ts
  const paneList = panes.map(p => `${p.paneType}/${p.paneId} (${p.eventCount})`).join(', ')
  const narrativeParts = [
    `Recorded ${events.length} user action(s) across ${panes.length} pane(s): ${paneList}.`,
  ]
  if (visitedUrls.size > 0) {
    narrativeParts.push(`Visited URL(s): ${[...visitedUrls].slice(0, 5).join(', ')}.`)
  }
  if (reviewComments.length > 0) {
    narrativeParts.push(`Review/inspect highlights: ${reviewComments.slice(-3).join(' | ')}.`)
  }
  if (consoleErrors.length > 0) {
    narrativeParts.push(`Console errors: ${consoleErrors.slice(-3).join(' | ')}.`)
  }
  if (allRecordingIds.size > 0) {
    narrativeParts.push(`Linked recordings: ${[...allRecordingIds].join(', ')}.`)
  }
  const narrative = narrativeParts.join(' ')

  const mdLines = [
    `### Sidebar User Activity (${events.length} event${events.length === 1 ? '' : 's'})`,
    ...(context.conversationId ? [`- Conversation: \`${context.conversationId}\``] : []),
    `- Window: \`${firstEventAt}\` -> \`${lastEventAt}\``,
    ...(allRecordingIds.size > 0 ? [`- Recordings: ${[...allRecordingIds].map(id => `\`${id}\``).join(', ')}`] : []),
    '',
  ]
  for (const pane of panes) {
    const actionBreakdown = Object.entries(pane.actions).map(([a, count]) => `${a}×${count}`).join(', ')
    mdLines.push(`#### ${pane.paneType} (\`${pane.paneId}\`) — ${actionBreakdown}`)
    if (pane.lastUrl) mdLines.push(`- Active URL: ${pane.lastUrl}`)
    for (const item of pane.recentHighlights) {
      mdLines.push(`- ${item}`)
    }
    mdLines.push('')
  }

  return Object.freeze({
    ...(context.conversationId ? { conversationId: context.conversationId } : {}),
    ...(context.sinceIso ? { sinceIso: context.sinceIso } : {}),
    totalEvents: events.length,
    firstEventAt,
    lastEventAt,
    panes: Object.freeze(panes),
    reviewComments: Object.freeze(reviewComments.slice(-20)),
    consoleErrors: Object.freeze(consoleErrors.slice(-20)),
    visitedUrls: Object.freeze([...visitedUrls].slice(0, 20)),
    recordingIds: Object.freeze([...allRecordingIds]),
    narrative,
    markdown: `${mdLines.join('\n').trimEnd()}\n`,
  })
}
