import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { formatUsageProviderLabel } from '../usage-overview-contracts.js'
import { cleanSingleLinePreview, workspaceBasename } from './types.js'
import type { SessionUsageObservation } from './usage-overview-scanner.js'

const VALID_PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u

export interface CodexSqliteUsageFallbackEntry {
  readonly sessionId: string
  readonly rolloutPath?: string
  readonly observation: SessionUsageObservation
}

interface SqliteFallbackRow {
  readonly id?: unknown
  readonly rollout_path?: unknown
  readonly created_at?: unknown
  readonly updated_at?: unknown
  readonly created_at_ms?: unknown
  readonly updated_at_ms?: unknown
  readonly recency_at_ms?: unknown
  readonly source?: unknown
  readonly thread_source?: unknown
  readonly attached_thread_parent_id?: unknown
  readonly model_provider?: unknown
  readonly model?: unknown
  readonly cwd?: unknown
  readonly title?: unknown
  readonly name?: unknown
  readonly preview?: unknown
  readonly first_user_message?: unknown
  readonly tokens_used?: unknown
}

function asNonEmptyStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

function toTimestampMs(msVal: unknown, secVal: unknown): number {
  if (typeof msVal === 'number' && Number.isFinite(msVal) && msVal > 0) {
    return msVal > 1e11 ? Math.round(msVal) : Math.round(msVal * 1000)
  }
  if (typeof secVal === 'number' && Number.isFinite(secVal) && secVal > 0) {
    return secVal > 1e11 ? Math.round(secVal) : Math.round(secVal * 1000)
  }
  return 0
}

/**
 * Returns true when a `state_<N>.sqlite` `threads` row represents a subagent,
 * guardian review, attached child thread, or forked child thread.
 * Excluding these prevents double-counting inherited parent `total_token_usage`.
 */
export function isCodexSubagentOrForkRow(row: {
  readonly source?: unknown
  readonly thread_source?: unknown
  readonly attached_thread_parent_id?: unknown
}): boolean {
  if (asNonEmptyStr(row.attached_thread_parent_id)) return true

  const threadSource = asNonEmptyStr(row.thread_source)?.toLowerCase()
  if (threadSource) {
    if (
      threadSource === 'subagent'
      || threadSource === 'guardian_review'
      || threadSource === 'agent_forked_thread'
      || threadSource.includes('subagent')
      || threadSource.includes('fork')
    ) {
      return true
    }
  }

  const rawSource = asNonEmptyStr(row.source)
  if (rawSource) {
    const lowerSource = rawSource.toLowerCase()
    if (lowerSource === 'subagent' || lowerSource.includes('subagent')) return true
    if (rawSource.startsWith('{')) {
      try {
        const parsed = JSON.parse(rawSource) as Record<string, unknown> | null
        if (parsed && typeof parsed === 'object') {
          if (
            parsed.subagent !== undefined
            || parsed.forked_from_id != null
            || parsed.parent_thread_id != null
          ) {
            return true
          }
        }
      } catch {
        // Malformed JSON source that didn't mention subagent -> treat conservatively as non-subagent.
      }
    }
  }

  return false
}

async function findLatestCodexStateSqlite(codexHome: string): Promise<string | undefined> {
  try {
    const entries = await readdir(codexHome)
    const candidates: { readonly version: number; readonly name: string }[] = []
    for (const name of entries) {
      const m = /^state_(\d+)\.sqlite$/u.exec(name)
      if (m) candidates.push({ version: Number(m[1]), name })
    }
    candidates.sort((a, b) => b.version - a.version)
    return candidates[0] ? path.join(codexHome, candidates[0].name) : undefined
  } catch {
    return undefined
  }
}

async function statSig(filePath: string): Promise<string> {
  try {
    const s = await stat(filePath)
    return `${s.size}:${Math.floor(s.mtimeMs)}`
  } catch {
    return '0:0'
  }
}

function buildFallbackObservation(row: SqliteFallbackRow): CodexSqliteUsageFallbackEntry | undefined {
  const id = asNonEmptyStr(row.id)
  if (!id) return undefined
  const tokensUsed = typeof row.tokens_used === 'number' && Number.isFinite(row.tokens_used)
    ? Math.floor(row.tokens_used)
    : 0
  if (tokensUsed <= 0) return undefined
  if (isCodexSubagentOrForkRow(row)) return undefined

  const updatedMs = toTimestampMs(row.recency_at_ms ?? row.updated_at_ms, row.updated_at)
  const createdMs = toTimestampMs(row.created_at_ms, row.created_at)
  const tsMs = updatedMs || createdMs
  if (tsMs <= 0) return undefined

  const rawProvider = asNonEmptyStr(row.model_provider) ?? 'openai'
  const providerId = VALID_PROVIDER_ID.test(rawProvider) ? rawProvider : 'openai'
  const model = asNonEmptyStr(row.model) ?? 'gpt-5'
  const cwd = typeof row.cwd === 'string' && row.cwd.startsWith('/') ? row.cwd : '/'
  const project = cwd !== '/' ? (workspaceBasename(cwd) ?? '') : ''
  const title = asNonEmptyStr(row.name)
    ?? cleanSingleLinePreview(asNonEmptyStr(row.title), 120)
    ?? cleanSingleLinePreview(asNonEmptyStr(row.preview) ?? asNonEmptyStr(row.first_user_message), 120)
    ?? id.slice(0, 8)
  const rolloutPath = asNonEmptyStr(row.rollout_path)

  const iso = new Date(tsMs).toISOString()
  const date = iso.slice(0, 10)
  const hourKey = iso.slice(0, 13)

  return {
    sessionId: id,
    ...(rolloutPath ? { rolloutPath } : {}),
    observation: {
      sessionId: id,
      canonicalKey: `codex:${id}`,
      providerId,
      providerLabel: formatUsageProviderLabel(providerId, 'codex'),
      runtime: 'codex',
      title,
      defaultModel: model,
      project,
      cwd,
      updatedAt: iso,
      updatedAtMs: tsMs,
      estimatedFromIndex: true,
      sourceKind: 'sqlite-fallback',
      buckets: [
        {
          date,
          hourKey,
          minTimestampMs: tsMs,
          maxTimestampMs: tsMs,
          model,
          inputTokens: tokensUsed,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          turns: 1,
          toolCalls: 0,
        },
      ],
    },
  }
}

/**
 * Strictly read-only loader for Codex `state_<N>.sqlite` thread usage fallbacks.
 * Caches loaded rows in memory keyed by SQLite + WAL stat signatures so warm polls
 * incur zero SQLite reopen overhead.
 */
export class CodexSqliteUsageFallbackReader {
  private lastFingerprint = ''
  private cachedById: ReadonlyMap<string, CodexSqliteUsageFallbackEntry> = new Map()
  private cachedAllThreadIds: ReadonlySet<string> = new Set()

  constructor(private readonly codexHome: string | undefined) {}

  async load(): Promise<{
    readonly fallbacksById: ReadonlyMap<string, CodexSqliteUsageFallbackEntry>
    readonly allThreadIds: ReadonlySet<string>
  }> {
    if (!this.codexHome || !existsSync(this.codexHome)) {
      return { fallbacksById: new Map(), allThreadIds: new Set() }
    }
    const sqlitePath = await findLatestCodexStateSqlite(this.codexHome)
    if (!sqlitePath || !existsSync(sqlitePath)) {
      return { fallbacksById: new Map(), allThreadIds: new Set() }
    }
    const [dbSig, walSig] = await Promise.all([statSig(sqlitePath), statSig(`${sqlitePath}-wal`)])
    const fp = `${sqlitePath}|${dbSig}|${walSig}`
    if (fp === this.lastFingerprint) {
      return { fallbacksById: this.cachedById, allThreadIds: this.cachedAllThreadIds }
    }

    const byId = new Map<string, CodexSqliteUsageFallbackEntry>()
    const allIds = new Set<string>()
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(sqlitePath, { readOnly: true })
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name?: string }[])
          .map(r => r.name ?? ''),
      )
      if (!tables.has('threads')) {
        this.lastFingerprint = fp
        this.cachedById = byId
        this.cachedAllThreadIds = allIds
        return { fallbacksById: byId, allThreadIds: allIds }
      }
      const cols = new Set(
        (db.prepare('PRAGMA table_info(threads)').all() as { name?: string }[]).map(c => c.name ?? ''),
      )
      if (!cols.has('id')) {
        this.lastFingerprint = fp
        this.cachedById = byId
        this.cachedAllThreadIds = allIds
        return { fallbacksById: byId, allThreadIds: allIds }
      }

      const idRows = db.prepare('SELECT id FROM threads').all() as { id?: unknown }[]
      for (const r of idRows) {
        const id = asNonEmptyStr(r.id)
        if (id) allIds.add(id)
      }

      if (cols.has('tokens_used')) {
        const selectCols = [
          'id',
          'tokens_used',
          ...[
            'rollout_path',
            'created_at',
            'updated_at',
            'created_at_ms',
            'updated_at_ms',
            'recency_at_ms',
            'source',
            'thread_source',
            'attached_thread_parent_id',
            'model_provider',
            'model',
            'cwd',
            'title',
            'name',
            'preview',
            'first_user_message',
          ].filter(c => cols.has(c)),
        ]
        const rows = db.prepare(
          `SELECT ${selectCols.join(', ')} FROM threads WHERE tokens_used > 0`,
        ).all() as SqliteFallbackRow[]

        for (const row of rows) {
          const entry = buildFallbackObservation(row)
          if (entry) {
            byId.set(entry.sessionId, entry)
          }
        }
      }
    } catch {
      // Unreadable or locked SQLite database -> degrade gracefully without crashing usage overview.
      return { fallbacksById: this.cachedById, allThreadIds: this.cachedAllThreadIds }
    } finally {
      db?.close()
    }

    this.lastFingerprint = fp
    this.cachedById = byId
    this.cachedAllThreadIds = allIds
    return { fallbacksById: byId, allThreadIds: allIds }
  }

  clear(): void {
    this.lastFingerprint = ''
    this.cachedById = new Map()
    this.cachedAllThreadIds = new Set()
  }
}
