import { appendFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { isCodexSubagentOrForkRow } from '../packages/cli/src/local-history/codex-sqlite-usage-fallback.js'
import { MAX_USAGE_SCAN_FILE_BYTES } from '../packages/cli/src/local-history/usage-overview-scanner.js'
import { UsageOverviewService } from '../packages/cli/src/local-history/usage-overview-service.js'
import { scanZstdJsonLinesForward } from '../packages/cli/src/local-history/zstd-jsonl-scanner.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function jsonLines(records: readonly Record<string, unknown>[]): string {
  return `${records.map(item => JSON.stringify(item)).join('\n')}\n`
}

function makeCodexRolloutRecords(input: {
  readonly id: string
  readonly ts: string
  readonly model?: string
  readonly provider?: string
  readonly cwd?: string
  readonly inputTokens: number
  readonly cachedInputTokens?: number
  readonly outputTokens: number
  readonly reasoningTokens?: number
  readonly title?: string
}): readonly Record<string, unknown>[] {
  const cached = input.cachedInputTokens ?? 0
  const reasoning = input.reasoningTokens ?? 0
  const total = input.inputTokens + input.outputTokens
  return [
    {
      timestamp: input.ts,
      type: 'session_meta',
      payload: {
        id: input.id,
        cwd: input.cwd ?? '/workspace/cordisx',
        model_provider: input.provider ?? 'openai',
        source: 'vscode',
      },
    },
    {
      timestamp: input.ts,
      type: 'turn_context',
      payload: { model: input.model ?? 'gpt-5.4', cwd: input.cwd ?? '/workspace/cordisx' },
    },
    {
      timestamp: input.ts,
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-1' },
    },
    ...(input.title
      ? [{ timestamp: input.ts, type: 'event_msg', payload: { type: 'user_message', message: input.title } }]
      : []),
    {
      timestamp: input.ts,
      ordinal: 1,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: input.inputTokens,
            cached_input_tokens: cached,
            cache_write_input_tokens: 0,
            output_tokens: input.outputTokens,
            reasoning_output_tokens: reasoning,
            total_tokens: total,
          },
          last_token_usage: {
            input_tokens: input.inputTokens,
            cached_input_tokens: cached,
            cache_write_input_tokens: 0,
            output_tokens: input.outputTokens,
            reasoning_output_tokens: reasoning,
            total_tokens: total,
          },
        },
      },
    },
  ]
}

function createCodexStateDb(
  sqlitePath: string,
  rows: readonly {
    readonly id: string
    readonly rollout_path: string | null
    readonly created_at: number
    readonly updated_at: number
    readonly source: string
    readonly thread_source?: string | null
    readonly attached_thread_parent_id?: string | null
    readonly model_provider: string
    readonly model?: string | null
    readonly cwd: string
    readonly title: string
    readonly tokens_used: number
    readonly archived?: number
  }[],
): void {
  const db = new DatabaseSync(sqlitePath)
  try {
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        thread_source TEXT,
        attached_thread_parent_id TEXT,
        model_provider TEXT NOT NULL,
        model TEXT,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0
      );
    `)
    const stmt = db.prepare(`
      INSERT INTO threads (
        id, rollout_path, created_at, updated_at, source, thread_source,
        attached_thread_parent_id, model_provider, model, cwd, title, tokens_used, archived
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const r of rows) {
      stmt.run(
        r.id,
        r.rollout_path,
        r.created_at,
        r.updated_at,
        r.source,
        r.thread_source ?? null,
        r.attached_thread_parent_id ?? null,
        r.model_provider,
        r.model ?? 'gpt-5.4',
        r.cwd,
        r.title,
        r.tokens_used,
        r.archived ?? 0,
      )
    }
  } finally {
    db.close()
  }
}

describe('Codex usage scanner completeness: .jsonl.zst, >64MB incremental cache, SQLite fallback, background indexing', () => {
  it('stream-decompresses .jsonl.zst rollouts, resolves ENOENT .jsonl -> .jsonl.zst, and dedupes coexisting twins', async () => {
    const root = await makeTempDir('cordisx-usage-zst-')
    const codexHome = path.join(root, '.codex')
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '10')
    await mkdir(sessionsDir, { recursive: true })

    const nowMs = Date.parse('2026-12-18T12:00:00.000Z')
    const indexedZstId = '11111111-aaaa-bbbb-cccc-000000000001'
    const unindexedZstId = '22222222-aaaa-bbbb-cccc-000000000002'
    const coexistingId = '33333333-aaaa-bbbb-cccc-000000000003'

    // 1. Indexed in state_5.sqlite pointing to `.jsonl`, but compressed in-place to `.jsonl.zst`!
    const missingPlainPath = path.join(sessionsDir, `rollout-2026-12-10-${indexedZstId}.jsonl`)
    const compressedPath = `${missingPlainPath}.zst`
    const indexedPayload = jsonLines(makeCodexRolloutRecords({
      id: indexedZstId,
      ts: '2026-12-10T10:00:00.000Z',
      inputTokens: 5_000,
      cachedInputTokens: 2_000,
      outputTokens: 1_000,
      reasoningTokens: 200,
      title: 'Compressed indexed thread',
    }))
    await writeFile(compressedPath, zstdCompressSync(Buffer.from(indexedPayload, 'utf8')))

    createCodexStateDb(path.join(codexHome, 'state_5.sqlite'), [
      {
        id: indexedZstId,
        rollout_path: missingPlainPath,
        created_at: Math.floor(Date.parse('2026-12-10T09:55:00.000Z') / 1000),
        updated_at: Math.floor(Date.parse('2026-12-10T10:00:00.000Z') / 1000),
        source: 'vscode',
        thread_source: 'user',
        model_provider: 'openai',
        cwd: '/workspace/cordisx',
        title: 'Compressed indexed thread',
        tokens_used: 99_999,
      },
    ])

    // 2. Unindexed `.jsonl.zst` in sessions/ discovered directly by walkJsonlFiles().
    const unindexedZstPath = path.join(sessionsDir, `rollout-2026-12-10-${unindexedZstId}.jsonl.zst`)
    const unindexedPayload = jsonLines(makeCodexRolloutRecords({
      id: unindexedZstId,
      ts: '2026-12-10T11:00:00.000Z',
      inputTokens: 3_000,
      cachedInputTokens: 1_000,
      outputTokens: 500,
      title: 'Unindexed zst rollout',
    }))
    await writeFile(unindexedZstPath, zstdCompressSync(Buffer.from(unindexedPayload, 'utf8')))

    // 3. Coexisting `.jsonl` and `.jsonl.zst` -> prefer `.jsonl` without double-counting!
    const twinPlainPath = path.join(sessionsDir, `rollout-2026-12-10-${coexistingId}.jsonl`)
    const twinPlainPayload = jsonLines(makeCodexRolloutRecords({
      id: coexistingId,
      ts: '2026-12-10T12:00:00.000Z',
      inputTokens: 2_000,
      outputTokens: 400,
      title: 'Plain twin wins',
    }))
    const twinStaleZstPayload = jsonLines(makeCodexRolloutRecords({
      id: coexistingId,
      ts: '2026-12-10T12:00:00.000Z',
      inputTokens: 77_000,
      outputTokens: 3_000,
      title: 'Stale zst ignored',
    }))
    await writeFile(twinPlainPath, twinPlainPayload)
    await writeFile(`${twinPlainPath}.zst`, zstdCompressSync(Buffer.from(twinStaleZstPayload, 'utf8')))

    // Also verify native zstd scanner directly parses records cleanly.
    const seenTypes: string[] = []
    const zstSummary = await scanZstdJsonLinesForward(compressedPath, {
      onRecord({ record }) {
        if (typeof record.type === 'string') seenTypes.push(record.type)
        return 'continue'
      },
    })
    expect(zstSummary.reachedEnd).toBe(true)
    expect(seenTypes).toContain('session_meta')
    expect(seenTypes).toContain('event_msg')

    const service = new UsageOverviewService({
      codexHome,
      now: () => nowMs,
      responseTtlMs: 60_000,
    })
    try {
      const overview = await service.getOverview({ range: 'all' })
      // Totals:
      // indexedZst: 5000 + 1000 = 6000 (exact rollout wins over sqlite 99_999!)
      // unindexedZst: 3000 + 500 = 3500
      // coexisting plain twin: 2000 + 400 = 2400 (not 80_000!)
      expect(overview.summary.sessionCount).toBe(3)
      expect(overview.summary.inputTokens).toBe(10_000)
      expect(overview.summary.cachedInputTokens).toBe(3_000)
      expect(overview.summary.outputTokens).toBe(1_900)
      expect(overview.summary.totalTokens).toBe(11_900)
      expect(overview.coverage.sqliteFallbackSources).toBeUndefined()
      expect(overview.coverage.partial).toBe(false)
      expect(overview.coverage.indexingInProgress).toBe(false)
    } finally {
      service.close()
    }
  })

  it(
    'scans >64MB rollouts via streaming, hits persistent disk cache at 0ms, and incrementally tails appended lines without double-counting',
    async () => {
      expect(MAX_USAGE_SCAN_FILE_BYTES).toBeGreaterThan(64 * 1024 * 1024)

      const root = await makeTempDir('cordisx-usage-large-cache-')
      const codexHome = path.join(root, '.codex')
      const cordisxHome = path.join(root, '.cordisx')
      const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '15')
      await mkdir(sessionsDir, { recursive: true })

      const nowMs = Date.parse('2026-12-18T12:00:00.000Z')
      const largeId = '44444444-5555-6666-7777-888888888888'
      const largeFile = path.join(sessionsDir, `rollout-2026-12-15-${largeId}.jsonl`)

      // Build a >65 MiB JSONL rollout using heavy `function_call_output` blobs (skipped in O(1) memory)
      // plus real `session_meta`, `turn_context`, and `token_count` events.
      const head = jsonLines(makeCodexRolloutRecords({
        id: largeId,
        ts: '2026-12-15T10:00:00.000Z',
        inputTokens: 10_000,
        cachedInputTokens: 6_000,
        outputTokens: 2_000,
        reasoningTokens: 400,
        title: 'Huge active rollout',
      }))
      const oneMbBlobLine = `${
        JSON.stringify({
          timestamp: '2026-12-15T10:01:00.000Z',
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'c1', output: 'x'.repeat(1024 * 1024) },
        })
      }\n`

      await writeFile(largeFile, head)
      const eightMbBlock = oneMbBlobLine.repeat(8)
      for (let i = 0; i < 8; i += 1) {
        await appendFile(largeFile, eightMbBlock)
      }
      // Add a turn near the end of the 65+ MiB file to prove full file is scanned past 64 MiB!
      await appendFile(
        largeFile,
        jsonLines([
          {
            timestamp: '2026-12-15T10:05:00.000Z',
            type: 'event_msg',
            payload: { type: 'task_started', turn_id: 'turn-2' },
          },
          {
            timestamp: '2026-12-15T10:05:05.000Z',
            ordinal: 2,
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: {
                  input_tokens: 15_000,
                  cached_input_tokens: 9_000,
                  cache_write_input_tokens: 0,
                  output_tokens: 3_000,
                  reasoning_output_tokens: 600,
                  total_tokens: 18_000,
                },
                last_token_usage: {
                  input_tokens: 5_000,
                  cached_input_tokens: 3_000,
                  cache_write_input_tokens: 0,
                  output_tokens: 1_000,
                  reasoning_output_tokens: 200,
                  total_tokens: 6_000,
                },
              },
            },
          },
        ]),
      )

      const stBefore = await stat(largeFile)
      expect(stBefore.size).toBeGreaterThan(64 * 1024 * 1024)

      // Pass 1: Cold scan -> scans the 65+ MiB file and writes persistent disk cache in `cordisxHome`.
      const service1 = new UsageOverviewService({
        codexHome,
        homeDir: cordisxHome,
        now: () => nowMs,
        maxScanMs: 30_000,
      })
      try {
        const res1 = await service1.getOverview({ range: 'all' })
        expect(res1.summary.sessionCount).toBe(1)
        expect(res1.summary.inputTokens).toBe(15_000)
        expect(res1.summary.cachedInputTokens).toBe(9_000)
        expect(res1.summary.outputTokens).toBe(3_000)
        expect(res1.summary.reasoningTokens).toBe(600)
        expect(res1.summary.totalTokens).toBe(18_000)
        expect(res1.summary.turnCount).toBe(2)
        expect(res1.coverage.scannedFiles).toBe(1)
        expect(res1.coverage.skippedSources).toBe(0)
        expect(res1.coverage.partial).toBe(false)
      } finally {
        service1.close()
      }

      const cacheFilePath = path.join(cordisxHome, 'cache', 'usage-overview-index-v1.json')
      const rawCache = JSON.parse(await readFile(cacheFilePath, 'utf8')) as {
        version: number
        entries: Record<string, { size: number; byteOffset: number; trackerState?: { trackerState?: unknown } }>
      }
      expect(rawCache.version).toBe(1)
      const entryKey = `codex-rollout:${largeFile}`
      expect(rawCache.entries[entryKey]?.size).toBe(stBefore.size)
      expect(rawCache.entries[entryKey]?.byteOffset).toBe(stBefore.size)

      // Pass 2: Fresh service instance loads persistent disk cache -> 0 files scanned!
      const service2 = new UsageOverviewService({
        codexHome,
        homeDir: cordisxHome,
        now: () => nowMs,
        maxScanMs: 30_000,
      })
      try {
        const res2 = await service2.getOverview({ range: 'all' })
        expect(res2.coverage.scannedFiles).toBe(0)
        expect(res2.summary.totalTokens).toBe(18_000)
        expect(res2.summary.inputTokens).toBe(15_000)
        expect(res2.summary.outputTokens).toBe(3_000)

        // Pass 3: Append a new turn (+4_000 input / +2_500 cached, +800 output / +150 reasoning)
        // plus a duplicate snapshot -> incremental tailing resumes from `byteOffset` without double-counting!
        await appendFile(
          largeFile,
          jsonLines([
            {
              timestamp: '2026-12-16T09:00:00.000Z',
              type: 'event_msg',
              payload: { type: 'task_started', turn_id: 'turn-3' },
            },
            {
              timestamp: '2026-12-16T09:00:05.000Z',
              ordinal: 3,
              type: 'event_msg',
              payload: {
                type: 'token_count',
                info: {
                  total_token_usage: {
                    input_tokens: 19_000,
                    cached_input_tokens: 11_500,
                    cache_write_input_tokens: 0,
                    output_tokens: 3_800,
                    reasoning_output_tokens: 750,
                    total_tokens: 22_800,
                  },
                  last_token_usage: {
                    input_tokens: 4_000,
                    cached_input_tokens: 2_500,
                    cache_write_input_tokens: 0,
                    output_tokens: 800,
                    reasoning_output_tokens: 150,
                    total_tokens: 4_800,
                  },
                },
              },
            },
            // Duplicate cumulative snapshot -> must contribute 0!
            {
              timestamp: '2026-12-16T09:00:06.000Z',
              ordinal: 4,
              type: 'event_msg',
              payload: {
                type: 'token_count',
                info: {
                  total_token_usage: {
                    input_tokens: 19_000,
                    cached_input_tokens: 11_500,
                    cache_write_input_tokens: 0,
                    output_tokens: 3_800,
                    reasoning_output_tokens: 750,
                    total_tokens: 22_800,
                  },
                  last_token_usage: {
                    input_tokens: 4_000,
                    cached_input_tokens: 2_500,
                    cache_write_input_tokens: 0,
                    output_tokens: 800,
                    reasoning_output_tokens: 150,
                    total_tokens: 4_800,
                  },
                },
              },
            },
          ]),
        )

        const tailStart = performance.now()
        const res3 = await service2.getOverview({ range: 'all', refresh: true })
        const tailDurationMs = performance.now() - tailStart
        expect(res3.coverage.scannedFiles).toBe(1)
        expect(res3.summary.inputTokens).toBe(19_000)
        expect(res3.summary.cachedInputTokens).toBe(11_500)
        expect(res3.summary.outputTokens).toBe(3_800)
        expect(res3.summary.reasoningTokens).toBe(750)
        expect(res3.summary.totalTokens).toBe(22_800)
        expect(res3.summary.turnCount).toBe(3)
        // Incremental tailing seeks directly to EOF-delta rather than re-reading 65+ MiB!
        expect(tailDurationMs).toBeLessThan(2_000)
        // Verify daily bucket attribution across both days
        expect(res3.byDay.find(d => d.date === '2026-12-15')?.totalTokens).toBe(18_000)
        expect(res3.byDay.find(d => d.date === '2026-12-16')?.totalTokens).toBe(4_800)
      } finally {
        service2.close()
      }
    },
    30_000,
  )

  it('recovers missing/broken-symlink root threads from state_5.sqlite while excluding subagents/forks and preferring readable rollouts', async () => {
    expect(isCodexSubagentOrForkRow({ source: 'vscode', thread_source: 'user' })).toBe(false)
    expect(isCodexSubagentOrForkRow({ source: 'vscode', thread_source: 'agent_created_thread' })).toBe(false)
    expect(isCodexSubagentOrForkRow({ source: 'cli', thread_source: null })).toBe(false)
    expect(isCodexSubagentOrForkRow({ source: 'subagent' })).toBe(true)
    expect(isCodexSubagentOrForkRow({ source: '{"subagent":{"other":"guardian"}}' })).toBe(true)
    expect(isCodexSubagentOrForkRow({ source: 'vscode', thread_source: 'agent_forked_thread' })).toBe(true)
    expect(isCodexSubagentOrForkRow({ source: 'vscode', thread_source: 'subagent' })).toBe(true)
    expect(isCodexSubagentOrForkRow({ source: 'vscode', attached_thread_parent_id: 'parent-1' })).toBe(true)

    const root = await makeTempDir('cordisx-usage-sqlite-fallback-')
    const codexHome = path.join(root, '.codex')
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '12')
    await mkdir(sessionsDir, { recursive: true })

    const nowMs = Date.parse('2026-12-18T12:00:00.000Z')
    const brokenSymlinkPath = path.join(sessionsDir, 'rollout-2026-12-12-broken.jsonl')
    await symlink('/Volumes/Nonexistent-External-Drive/rollout-2026-12-12-broken.jsonl', brokenSymlinkPath)

    const readableId = 'aaaa1111-2222-3333-4444-555555555555'
    const readablePlainPath = path.join(sessionsDir, `rollout-2026-12-12-${readableId}.jsonl`)
    await writeFile(
      `${readablePlainPath}.zst`,
      zstdCompressSync(Buffer.from(
        jsonLines(makeCodexRolloutRecords({
          id: readableId,
          ts: '2026-12-12T10:00:00.000Z',
          inputTokens: 3_000,
          outputTokens: 500,
          title: 'Readable compressed rollout',
        })),
        'utf8',
      )),
    )

    const sqlitePath = path.join(codexHome, 'state_5.sqlite')
    createCodexStateDb(sqlitePath, [
      // Root thread with broken symlink -> MUST recover via SQLite fallback!
      {
        id: 'bbbb1111-2222-3333-4444-555555555555',
        rollout_path: brokenSymlinkPath,
        created_at: Math.floor(Date.parse('2026-12-12T08:00:00.000Z') / 1000),
        updated_at: Math.floor(Date.parse('2026-12-12T09:00:00.000Z') / 1000),
        source: 'vscode',
        thread_source: 'user',
        model_provider: 'openai',
        model: 'gpt-5.4',
        cwd: '/workspace/offloaded-repo',
        title: 'Offloaded root thread',
        tokens_used: 12_500_000,
        archived: 1,
      },
      // Root thread with null rollout_path -> MUST recover via SQLite fallback!
      {
        id: 'cccc1111-2222-3333-4444-555555555555',
        rollout_path: null,
        created_at: Math.floor(Date.parse('2026-12-13T08:00:00.000Z') / 1000),
        updated_at: Math.floor(Date.parse('2026-12-13T09:00:00.000Z') / 1000),
        source: 'vscode',
        thread_source: 'agent_created_thread',
        model_provider: 'fm-aiden',
        model: 'gpt-5.4',
        cwd: '/workspace/cordisx',
        title: 'Null path root thread',
        tokens_used: 4_000_000,
      },
      // Root thread whose `.jsonl.zst` IS readable -> exact rollout (3_500) MUST win over SQLite (99_999_999)!
      {
        id: readableId,
        rollout_path: readablePlainPath,
        created_at: Math.floor(Date.parse('2026-12-12T09:50:00.000Z') / 1000),
        updated_at: Math.floor(Date.parse('2026-12-12T10:00:00.000Z') / 1000),
        source: 'vscode',
        thread_source: 'user',
        model_provider: 'openai',
        model: 'gpt-5.4',
        cwd: '/workspace/cordisx',
        title: 'Readable compressed rollout',
        tokens_used: 99_999_999,
      },
      // Subagent -> MUST BE EXCLUDED!
      {
        id: 'dddd1111-2222-3333-4444-555555555555',
        rollout_path: '/Volumes/Nonexistent/subagent.jsonl',
        created_at: Math.floor(Date.parse('2026-12-12T08:00:00.000Z') / 1000),
        updated_at: Math.floor(Date.parse('2026-12-12T09:00:00.000Z') / 1000),
        source: '{"subagent":{"thread_spawn":{"parent_thread_id":"bbbb1111-2222-3333-4444-555555555555","depth":1}}}',
        thread_source: 'subagent',
        model_provider: 'openai',
        cwd: '/workspace/offloaded-repo',
        title: 'Subagent worker',
        tokens_used: 50_000_000,
      },
      // Guardian review -> MUST BE EXCLUDED!
      {
        id: 'eeee1111-2222-3333-4444-555555555555',
        rollout_path: '/Volumes/Nonexistent/guardian.jsonl',
        created_at: Math.floor(Date.parse('2026-12-12T08:00:00.000Z') / 1000),
        updated_at: Math.floor(Date.parse('2026-12-12T09:00:00.000Z') / 1000),
        source: '{"subagent":{"other":"guardian"}}',
        thread_source: 'guardian_review',
        model_provider: 'openai',
        cwd: '/workspace/offloaded-repo',
        title: 'Guardian review',
        tokens_used: 20_000_000,
      },
      // Forked child thread -> MUST BE EXCLUDED!
      {
        id: 'ffff1111-2222-3333-4444-555555555555',
        rollout_path: '/Volumes/Nonexistent/fork.jsonl',
        created_at: Math.floor(Date.parse('2026-12-12T08:00:00.000Z') / 1000),
        updated_at: Math.floor(Date.parse('2026-12-12T09:00:00.000Z') / 1000),
        source: 'vscode',
        thread_source: 'agent_forked_thread',
        model_provider: 'openai',
        cwd: '/workspace/offloaded-repo',
        title: 'Forked child',
        tokens_used: 30_000_000,
      },
      // Attached child thread -> MUST BE EXCLUDED!
      {
        id: '99991111-2222-3333-4444-555555555555',
        rollout_path: '/Volumes/Nonexistent/attached.jsonl',
        created_at: Math.floor(Date.parse('2026-12-12T08:00:00.000Z') / 1000),
        updated_at: Math.floor(Date.parse('2026-12-12T09:00:00.000Z') / 1000),
        source: 'vscode',
        thread_source: 'user',
        attached_thread_parent_id: 'bbbb1111-2222-3333-4444-555555555555',
        model_provider: 'openai',
        cwd: '/workspace/offloaded-repo',
        title: 'Attached child',
        tokens_used: 10_000_000,
      },
    ])

    const dbStatBefore = await stat(sqlitePath)
    const service = new UsageOverviewService({
      codexHome,
      now: () => nowMs,
    })
    try {
      const overview = await service.getOverview({ range: 'all' })
      expect(overview.summary.sessionCount).toBe(3)
      expect(overview.summary.totalTokens).toBe(12_500_000 + 4_000_000 + 3_500)
      expect(overview.coverage.sqliteFallbackSources).toBe(2)
      expect(overview.coverage.partial).toBe(false)
      expect(overview.coverage.indexingInProgress).toBe(false)
      expect(overview.byDay.find(d => d.date === '2026-12-12')?.totalTokens).toBe(12_503_500)
      expect(overview.byDay.find(d => d.date === '2026-12-13')?.totalTokens).toBe(4_000_000)
      expect(overview.byProvider.map(p => p.providerId).sort()).toEqual(['fm-aiden', 'openai'])

      // Verify state_5.sqlite was accessed strictly read-only (untouched size & mtime).
      const dbStatAfter = await stat(sqlitePath)
      expect(dbStatAfter.size).toBe(dbStatBefore.size)
      expect(dbStatAfter.mtimeMs).toBe(dbStatBefore.mtimeMs)
    } finally {
      service.close()
    }
  })

  it('returns partial: true, indexingInProgress: true on budget timeout and completes via background indexing', async () => {
    const root = await makeTempDir('cordisx-usage-bg-index-')
    const codexHome = path.join(root, '.codex')
    const cordisxHome = path.join(root, '.cordisx')
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '14')
    await mkdir(sessionsDir, { recursive: true })

    const nowMs = Date.parse('2026-12-18T12:00:00.000Z')
    for (let i = 1; i <= 5; i += 1) {
      const id = `0000000${i}-1111-2222-3333-444444444444`
      const payload = jsonLines(makeCodexRolloutRecords({
        id,
        ts: `2026-12-1${i}T10:00:00.000Z`,
        inputTokens: 1_000 * i,
        outputTokens: 100 * i,
        title: `Session ${i}`,
      }))
      if (i % 2 === 0) {
        await writeFile(
          path.join(sessionsDir, `rollout-2026-12-1${i}-${id}.jsonl.zst`),
          zstdCompressSync(Buffer.from(payload, 'utf8')),
        )
      } else {
        await writeFile(path.join(sessionsDir, `rollout-2026-12-1${i}-${id}.jsonl`), payload)
      }
    }

    // Force immediate time budget hit after scanning the first uncached file.
    const service = new UsageOverviewService({
      codexHome,
      homeDir: cordisxHome,
      now: () => nowMs,
      maxScanMs: 0,
    })
    try {
      const partialRes = await service.getOverview({ range: 'all' })
      expect(partialRes.coverage.partial).toBe(true)
      expect(partialRes.coverage.indexingInProgress).toBe(true)
      expect(partialRes.summary.sessionCount).toBe(1)

      // Wait for the coalesced background indexing pass to finish caching all 5 sessions.
      await service.waitForBackgroundIndexing()

      const completeRes = await service.getOverview({ range: 'all' })
      expect(completeRes.coverage.partial).toBe(false)
      expect(completeRes.coverage.indexingInProgress).toBe(false)
      expect(completeRes.coverage.scannedFiles).toBe(0)
      expect(completeRes.summary.sessionCount).toBe(5)
      // Total tokens = sum_{i=1..5}(1100 * i) = 1100 * 15 = 16_500
      expect(completeRes.summary.totalTokens).toBe(16_500)
    } finally {
      service.close()
    }
  })
})
