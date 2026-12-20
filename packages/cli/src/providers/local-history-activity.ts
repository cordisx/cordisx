import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { CordisXTaskContentItem, CordisXTurnProjection } from '../contracts.js'
import { projectItem } from './local-turn-projection.js'

type Activity = NonNullable<CordisXTaskContentItem['activity']>
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/\p{Cc}/u.test(v)
const names = new Set([
  'mcpToolCall',
  'dynamicToolCall',
  'commandExecution',
  'fileChange',
  'webSearch',
  'contextCompaction',
  'ContextCompaction',
])

function storedActivity(raw: unknown): Activity | undefined {
  if (typeof raw !== 'string' || raw.length > 1024) return undefined
  try {
    const item = JSON.parse(raw)
    if (
      item?.contract !== 'cordisx.platform-history-activity/v1' || item.schemaVersion !== 1
      || !['tool', 'compaction'].includes(item.kind)
      || !['in-progress', 'completed', 'failed', 'declined', 'unknown'].includes(item.state)
    ) return undefined
    return {
      contract: 'cordisx.platform-history-activity/v1',
      schemaVersion: 1,
      kind: item.kind,
      state: item.state,
      ...(item.kind === 'tool' && typeof item.name === 'string'
          && /^[a-zA-Z0-9_.:-]{1,128}(?: \/ [a-zA-Z0-9_.:-]{1,128})?$/u.test(item.name)
        ? { name: item.name }
        : {}),
      ...(item.kind === 'tool' && Number.isInteger(item.exitCode) && item.exitCode >= -2147483648
          && item.exitCode <= 2147483647
        ? { exitCode: item.exitCode }
        : {}),
    }
  } catch {
    return undefined
  }
}

/** Some native versions omit tool items from thread/read. Retain only observed activity and ordering IDs. */
export class LocalHistoryActivity {
  private readonly watched = new Set<string>()
  private database?: DatabaseSync
  private readonly file: string

  constructor(directory: string, provider: string) {
    this.file = path.join(
      directory,
      'cordisx-history-activity',
      createHash('sha256').update(provider).digest('hex') + '.sqlite',
    )
  }

  watch(thread: string) {
    if (!id(thread)) return
    this.watched.delete(thread)
    this.watched.add(thread)
    if (this.watched.size > 256) this.watched.delete(this.watched.values().next().value!)
  }

  private open(create: boolean) {
    if (this.database) return this.database
    if (!create && !existsSync(this.file)) return undefined
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    closeSync(openSync(this.file, 'a', 0o600))
    const db = new DatabaseSync(this.file)
    try {
      db.exec(
        'CREATE TABLE IF NOT EXISTS items (thread TEXT, turn TEXT, item TEXT, activity TEXT, done INTEGER NOT NULL, UNIQUE(thread,turn,item)); CREATE INDEX IF NOT EXISTS by_thread ON items(thread)',
      )
    } catch (error) {
      db.close()
      throw error
    }
    this.database = db
    return db
  }

  observe(method: string, thread: string | undefined, turn: string | undefined, input: unknown) {
    if (!id(thread) || !this.watched.has(thread) || !id(turn) || !['item/started', 'item/completed'].includes(method)) {
      return
    }
    if (!input || typeof input !== 'object') return
    const row = input as Record<string, unknown>
    if (!id(row.id) || typeof row.type !== 'string') return
    const anchor = row.type === 'agentMessage' || row.type === 'userMessage'
    if (!anchor && !names.has(row.type)) return
    // Never pass tool arguments, text, output or attachment paths into the ledger.
    const projected = anchor
      ? undefined
      : projectItem({
        id: row.id,
        type: row.type,
        server: row.server,
        tool: row.tool,
        status: row.status,
        exitCode: row.exitCode,
      }, 0).activity
    const value = projected?.kind === 'compaction'
      ? { ...projected, state: method === 'item/started' ? 'in-progress' : 'completed' }
      : projected
    try {
      const db = this.open(true)!
      db.prepare(
        'INSERT INTO items(thread,turn,item,activity,done) VALUES(?,?,?,?,?) ON CONFLICT(thread,turn,item) DO UPDATE SET activity=excluded.activity,done=excluded.done WHERE items.done=0',
      )
        .run(thread, turn, row.id, value ? JSON.stringify(value) : null, method === 'item/completed' ? 1 : 0)
      db.exec('DELETE FROM items WHERE rowid <= (SELECT max(rowid) FROM items) - 8192')
    } catch { /* Native history remains readable if local metadata cannot be stored. */ }
  }

  merge(thread: string, turns: readonly CordisXTurnProjection[]): readonly CordisXTurnProjection[] {
    this.watch(thread)
    try {
      const db = this.open(false)
      if (!db) return turns
      const rows = db.prepare('SELECT turn,item,activity FROM items WHERE thread=? ORDER BY rowid').all(thread)
      const groups = new Map<string, { id: string; activity?: Activity }[]>()
      for (const row of rows) {
        if (!id(row.turn) || !id(row.item)) continue
        const entries = groups.get(row.turn) ?? []
        const activity = storedActivity(row.activity)
        entries.push({ id: row.item, ...(activity ? { activity } : {}) })
        groups.set(row.turn, entries)
      }
      return turns.map(turn => {
        const observed = groups.get(turn.id)
        if (!observed?.some(row => row.activity)) return turn
        const output: CordisXTaskContentItem[] = []
        const following = new Map<string, CordisXTaskContentItem[]>()
        const source = new Map(turn.items.map(item => [item.id, item]))
        // Native history may assign new IDs to compaction markers when replaying a turn.
        // A notification with a different ID cannot identify an additional compaction or its state.
        const hasNativeCompaction = turn.items.some(item => item.activity?.kind === 'compaction')
        let insert: CordisXTaskContentItem[] = []
        for (const entry of observed) {
          const original = source.get(entry.id)
          if (original) {
            following.set(entry.id, insert)
            insert = []
            if (entry.activity && (!original.activity || original.activity.state === 'unknown')) {
              source.set(entry.id, { ...original, activity: entry.activity })
            }
          } else if (entry.activity && !(hasNativeCompaction && entry.activity.kind === 'compaction')) {
            insert.push({
              id: entry.id,
              kind: entry.activity.kind === 'tool' ? 'tool' : 'unknown',
              activity: entry.activity,
            })
          }
        }
        for (const original of turn.items) output.push(...following.get(original.id) ?? [], source.get(original.id)!)
        return { ...turn, items: [...output, ...insert] }
      })
    } catch {
      return turns
    }
  }

  forget(thread: string) {
    this.watched.delete(thread)
    try {
      this.open(false)?.prepare('DELETE FROM items WHERE thread=?').run(thread)
    } catch { /* Optional projection. */ }
  }

  close() {
    this.watched.clear()
    this.database?.close()
  }
}
