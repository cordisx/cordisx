import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { readCodexRolloutInputImage } from '../packages/cli/src/launcher/attachment-preview.js'
import {
  CodexLocalDiscovery,
  LocalMultiRuntimeHistoryCatalog,
  readHeadJsonLines,
  scanJsonLinesBackward,
} from '../packages/cli/src/local-history/index.js'
import {
  readZstdHeadJsonLines,
  scanZstdJsonLinesBackward,
} from '../packages/cli/src/local-history/zstd-jsonl-scanner.js'
import { extractCodexSessionIdFromPath } from '../packages/cli/src/local-history/transcript-codex-user-images.js'

const compressZstd = promisify(zlib.zstdCompress)
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

async function writeZstJsonl(filePath: string, records: readonly Record<string, unknown>[]): Promise<Buffer> {
  const plain = Buffer.from(records.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  const compressed = await compressZstd(plain)
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, compressed)
  return plain
}

function createCodexStateSqlite(
  dbPath: string,
  row: {
    readonly id: string
    readonly rolloutPath: string
    readonly title: string
    readonly cwd: string
    readonly archived?: number
  },
): void {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      model_provider TEXT,
      cwd TEXT,
      title TEXT,
      archived INTEGER,
      model TEXT
    );
  `)
  db.prepare(`
    INSERT INTO threads (id, rollout_path, created_at, updated_at, model_provider, cwd, title, archived, model)
    VALUES (?, ?, ?, ?, 'openai', ?, ?, ?, 'gpt-6.1-terra')
  `).run(row.id, row.rolloutPath, 1_797_173_697, 1_797_179_930, row.cwd, row.title, row.archived ?? 0)
  db.close()
}

// 1x1 valid PNG pixel
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

function buildTurnRecords(
  sessionId: string,
  turnCount: number,
  options?: { readonly includeImageOnTurn?: number; readonly padChars?: number },
): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [
    {
      timestamp: '2026-12-13T14:54:58.000Z',
      type: 'session_meta',
      payload: {
        session_id: sessionId,
        cwd: '/Users/test/project',
        model_provider: 'openai',
      },
    },
    {
      timestamp: '2026-12-13T14:54:58.100Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'System developer instructions for zstd test.' }],
      },
    },
  ]

  for (let i = 1; i <= turnCount; i += 1) {
    const turnId = `turn-${String(i).padStart(3, '0')}`
    const ts = `2026-12-13T15:${String(i).padStart(2, '0')}:00.000Z`
    records.push({
      timestamp: ts,
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: turnId },
    })
    const userContent: Record<string, unknown>[] = [
      { type: 'input_text', text: `User prompt ${i}` },
    ]
    if (options?.includeImageOnTurn === i) {
      userContent.push({
        type: 'input_image',
        image_url: `data:image/png;base64,${TINY_PNG_BASE64}`,
      })
    }
    records.push({
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'message',
        id: `user-${i}`,
        role: 'user',
        content: userContent,
      },
    })
    if (options?.padChars && options.padChars > 0) {
      records.push({
        timestamp: ts,
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: `call-${i}`,
          output: 'P'.repeat(options.padChars),
        },
      })
    }
    records.push({
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'message',
        id: `assistant-${i}`,
        role: 'assistant',
        content: [{ type: 'output_text', text: `Assistant reply ${i}` }],
      },
    })
    records.push({
      timestamp: ts,
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: turnId },
    })
  }
  return records
}

describe('Codex .jsonl.zst local-history support', () => {
  it('reads head records with early maxLines stop via native zstd and subprocess fallback', async () => {
    const dir = await makeTempDir('cx-zstd-head-')
    const sessionId = '01a26fe6-5bec-7091-bc8d-d6213daa2105'
    const zstPath = path.join(dir, `rollout-${sessionId}.jsonl.zst`)
    await writeZstJsonl(zstPath, buildTurnRecords(sessionId, 6))

    const nativeHead = await readHeadJsonLines(zstPath, { maxLines: 4 })
    expect(nativeHead.records).toHaveLength(4)
    expect(nativeHead.records[0]?.startOffset).toBe(0)
    expect(nativeHead.records[0]?.record.type).toBe('session_meta')
    expect(nativeHead.records[1]?.record.type).toBe('response_item')

    const subHead = await readZstdHeadJsonLines(zstPath, { maxLines: 4, forceSubprocess: true })
    expect(subHead.records.map(r => r.startOffset)).toEqual(nativeHead.records.map(r => r.startOffset))
    expect(subHead.records.map(r => r.endOffset)).toEqual(nativeHead.records.map(r => r.endOffset))
  })

  it('scans .jsonl.zst backwards with beforeOffset, shouldSkipRawLine, and tail-window maxScannedBytes', async () => {
    const dir = await makeTempDir('cx-zstd-back-')
    const sessionId = '01a26fe6-5bec-7091-bc8d-d6213daa2105'
    const zstPath = path.join(dir, `rollout-${sessionId}.jsonl.zst`)
    const plain = await writeZstJsonl(zstPath, buildTurnRecords(sessionId, 10, { padChars: 2048 }))

    const collectTurnStarts = async (
      fn: typeof scanZstdJsonLinesBackward,
      opts: Parameters<typeof scanZstdJsonLinesBackward>[1],
    ) => {
      const seen: { turnId: string; startOffset: number }[] = []
      const summary = await fn(zstPath, {
        ...opts,
        onRecord(entry) {
          const payload = entry.record.payload as Record<string, unknown> | undefined
          if (entry.record.type === 'event_msg' && payload?.type === 'task_started') {
            seen.push({ turnId: String(payload.turn_id), startOffset: entry.startOffset })
          }
          return opts.onRecord(entry)
        },
      })
      return { seen, summary }
    }

    const fullNative = await collectTurnStarts(scanZstdJsonLinesBackward, {
      shouldSkipRawLine: buf => buf.includes(Buffer.from('"custom_tool_call_output"')),
      onRecord: () => 'continue',
    })
    expect(fullNative.summary.reachedBeginning).toBe(true)
    expect(fullNative.summary.fileSize).toBe(plain.byteLength)
    expect(fullNative.seen.map(s => s.turnId)).toEqual([
      'turn-010',
      'turn-009',
      'turn-008',
      'turn-007',
      'turn-006',
      'turn-005',
      'turn-004',
      'turn-003',
      'turn-002',
      'turn-001',
    ])

    const fullSub = await collectTurnStarts(scanZstdJsonLinesBackward, {
      forceSubprocess: true,
      shouldSkipRawLine: buf => buf.includes(Buffer.from('"custom_tool_call_output"')),
      onRecord: () => 'continue',
    })
    expect(fullSub.seen).toEqual(fullNative.seen)

    // Verify beforeOffset returns strictly older records using decompressed byte offsets.
    const cutoff = fullNative.seen.find(s => s.turnId === 'turn-006')!.startOffset
    const older = await collectTurnStarts(scanJsonLinesBackward as typeof scanZstdJsonLinesBackward, {
      beforeOffset: cutoff,
      onRecord: () => 'continue',
    })
    expect(older.summary.reachedBeginning).toBe(true)
    expect(older.seen.map(s => s.turnId)).toEqual([
      'turn-005',
      'turn-004',
      'turn-003',
      'turn-002',
      'turn-001',
    ])

    // Verify maxScannedBytes acts as a TAIL window (newest records), not a forward prefix cap.
    const tailWindow = await collectTurnStarts(scanJsonLinesBackward as typeof scanZstdJsonLinesBackward, {
      maxScannedBytes: 8_000,
      onRecord: () => 'continue',
    })
    expect(tailWindow.summary.reachedBeginning).toBe(false)
    expect(tailWindow.seen.length).toBeGreaterThan(0)
    expect(tailWindow.seen[0]?.turnId).toBe('turn-010')
    expect(tailWindow.seen.some(s => s.turnId === 'turn-001')).toBe(false)
  })

  it('reads paginated turns, timelineIndex, contextSources, and archived fallback for SQLite-indexed .jsonl.zst', async () => {
    const codexHome = await makeTempDir('cx-zstd-home-')
    const stateDir = await makeTempDir('cx-zstd-state-')
    const sessionId = '01a26fe6-5bec-7091-bc8d-d6213daa2105'
    const missingPlainPath = path.join(
      codexHome,
      'sessions/2026/12/13',
      `rollout-2026-12-13T22-54-57-${sessionId}.jsonl`,
    )
    const zstPath = `${missingPlainPath}.zst`

    await writeZstJsonl(zstPath, buildTurnRecords(sessionId, 8, { includeImageOnTurn: 2 }))
    createCodexStateSqlite(path.join(codexHome, 'state_5.sqlite'), {
      id: sessionId,
      rolloutPath: missingPlainPath,
      title: 'Compressed session',
      cwd: '/Users/test/project',
    })

    const catalog = new LocalMultiRuntimeHistoryCatalog({
      codexHome,
      stateDir,
      includeExternalRuntimes: false,
    })
    await catalog.ensureFresh()

    expect(catalog.shouldPreferRawRead({ providerId: 'openai', remoteSessionId: sessionId }, 100)).toBe(true)

    const page1 = await catalog.read({
      session: { providerId: 'openai', remoteSessionId: sessionId },
      limit: 3,
    })
    expect(page1?.ok).toBe(true)
    if (!page1?.ok) return
    expect(page1.value.historySource).toBe('raw-transcript')
    expect(page1.value.turns.map(t => t.id)).toEqual(['turn-006', 'turn-007', 'turn-008'])
    expect(page1.value.hasOlderTurns).toBe(true)
    expect(page1.value.nextBeforeCursor).toBeTruthy()
    expect(page1.value.totalTurnCount).toBe(8)
    expect(page1.value.timelineIndex?.totalTurns).toBe(8)
    expect(page1.value.contextSources?.length ?? 0).toBeGreaterThan(0)

    const page2 = await catalog.read({
      session: { providerId: 'openai', remoteSessionId: sessionId },
      limit: 3,
      beforeCursor: page1.value.nextBeforeCursor,
    })
    expect(page2?.ok).toBe(true)
    if (!page2?.ok) return
    expect(page2.value.turns.map(t => t.id)).toEqual(['turn-003', 'turn-004', 'turn-005'])
    expect(page2.value.hasOlderTurns).toBe(true)

    const page3 = await catalog.read({
      session: { providerId: 'openai', remoteSessionId: sessionId },
      limit: 3,
      beforeCursor: page2.value.nextBeforeCursor,
    })
    expect(page3?.ok).toBe(true)
    if (!page3?.ok) return
    expect(page3.value.turns.map(t => t.id)).toEqual(['turn-001', 'turn-002'])
    expect(page3.value.hasOlderTurns).toBe(false)

    // Verify standalone context sources reader resolves `.jsonl.zst` when SQLite points to `.jsonl`.
    const standaloneContext = await catalog.readContextSources({ providerId: 'openai', remoteSessionId: sessionId })
    expect(standaloneContext?.length ?? 0).toBeGreaterThan(0)

    // Verify rolloutImage preview and session ID extraction work for `.jsonl.zst`.
    expect(extractCodexSessionIdFromPath(zstPath)).toBe(sessionId)
    const userMsgWithImg = page3.value.turns.find(t => t.id === 'turn-002')?.items.find(i => i.kind === 'user-message')
    const rolloutRef = userMsgWithImg?.imageAttachments?.[0]?.rolloutImage
    expect(rolloutRef).toBeTruthy()
    const preview = await readCodexRolloutInputImage({ ref: rolloutRef!, codexHome })
    expect(preview?.mediaType).toBe('image/png')
    expect(preview?.bytes.byteLength).toBeGreaterThan(0)

    // Verify findRolloutFileById finds `.jsonl.zst` in `archived_sessions/`.
    const archivedId = '01a26fe6-5bec-7091-bc8d-d6213daa9999'
    const archivedZst = path.join(codexHome, 'archived_sessions', `rollout-2026-12-13-${archivedId}.jsonl.zst`)
    await writeZstJsonl(archivedZst, buildTurnRecords(archivedId, 1))
    const discovery = new CodexLocalDiscovery(codexHome)
    expect(await discovery.findRolloutFileById(archivedId)).toBe(archivedZst)
  })
})
