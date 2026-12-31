import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearTailReadCacheForTests,
  getTailReadCacheStatsForTests,
  readTranscriptTail,
} from '../packages/cli/src/local-history/transcript-parsers.js'

const tempDirs: string[] = []

afterEach(async () => {
  clearTailReadCacheForTests()
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-tail-cache-'))
  tempDirs.push(dir)
  return dir
}

function codexLines(sessionId: string, count: number): string {
  const lines = [
    JSON.stringify({
      timestamp: '2026-12-12T10:00:00.000Z',
      type: 'session_meta',
      payload: { id: sessionId, cwd: '/workspace', model_provider: 'openai', model: 'gpt-5.4' },
    }),
  ]
  for (let i = 0; i < count; i += 1) {
    lines.push(
      JSON.stringify({
        timestamp: `2026-12-12T10:00:${String(i).padStart(2, '0')}.100Z`,
        type: 'event_msg',
        payload: { type: 'user_message', message: `User ${i}` },
      }),
      JSON.stringify({
        timestamp: `2026-12-12T10:00:${String(i).padStart(2, '0')}.200Z`,
        type: 'event_msg',
        payload: { type: 'agent_message', message: `Reply ${i}` },
      }),
    )
  }
  return `${lines.join('\n')}\n`
}

describe('readTranscriptTail stat-validated LRU cache', () => {
  it('returns cached identical result on hit and isolates caller mutations', async () => {
    const dir = await makeTempDir()
    const file = path.join(dir, 'rollout-1.jsonl')
    await writeFile(file, codexLines('sess-1', 2), 'utf8')

    const first = await readTranscriptTail('codex-rollout', file, { limit: 10 })
    expect(getTailReadCacheStatsForTests()).toEqual({ hits: 0, misses: 1, size: 1 })
    expect(first.turns).toHaveLength(2)

    const snapshot = structuredClone(first)
    ;(first.turns as unknown[]).push({ id: 'mutated' })

    const second = await readTranscriptTail('codex-rollout', file, { limit: 10 })
    expect(getTailReadCacheStatsForTests()).toEqual({ hits: 1, misses: 1, size: 1 })
    expect(second).toEqual(snapshot)

    // Different options produce a separate cache key.
    await readTranscriptTail('codex-rollout', file, { limit: 1 })
    expect(getTailReadCacheStatsForTests()).toEqual({ hits: 1, misses: 2, size: 2 })
  })

  it('invalidates cached entry immediately when the file is appended', async () => {
    const dir = await makeTempDir()
    const file = path.join(dir, 'rollout-append.jsonl')
    await writeFile(file, codexLines('sess-append', 1), 'utf8')

    const before = await readTranscriptTail('codex-rollout', file, { limit: 10 })
    expect(before.turns).toHaveLength(1)
    expect(getTailReadCacheStatsForTests()).toEqual({ hits: 0, misses: 1, size: 1 })

    await appendFile(
      file,
      [
        JSON.stringify({
          timestamp: '2026-12-12T10:01:00.100Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'User 1' },
        }),
        JSON.stringify({
          timestamp: '2026-12-12T10:01:00.200Z',
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'Reply 1' },
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const after = await readTranscriptTail('codex-rollout', file, { limit: 10 })
    expect(after.turns).toHaveLength(2)
    expect(after.turns[1]?.items[0]?.text).toBe('User 1')
    expect(getTailReadCacheStatsForTests()).toEqual({ hits: 0, misses: 2, size: 1 })
  })

  it('evicts the least-recently-used entry when exceeding 32 entries', async () => {
    const dir = await makeTempDir()
    const files: string[] = []
    for (let i = 0; i < 33; i += 1) {
      const file = path.join(dir, `rollout-${i}.jsonl`)
      await writeFile(file, codexLines(`sess-${i}`, 1), 'utf8')
      files.push(file)
    }

    for (let i = 0; i < 32; i += 1) {
      await readTranscriptTail('codex-rollout', files[i]!, { limit: 10 })
    }
    expect(getTailReadCacheStatsForTests()).toEqual({ hits: 0, misses: 32, size: 32 })

    // Touch entry 0 so it becomes MRU; entry 1 becomes LRU.
    await readTranscriptTail('codex-rollout', files[0]!, { limit: 10 })
    expect(getTailReadCacheStatsForTests()).toEqual({ hits: 1, misses: 32, size: 32 })

    // Reading entry 32 evicts entry 1 while keeping size bounded at 32.
    await readTranscriptTail('codex-rollout', files[32]!, { limit: 10 })
    expect(getTailReadCacheStatsForTests()).toEqual({ hits: 1, misses: 33, size: 32 })

    // Entry 0 should still hit.
    await readTranscriptTail('codex-rollout', files[0]!, { limit: 10 })
    expect(getTailReadCacheStatsForTests()).toEqual({ hits: 2, misses: 33, size: 32 })

    // Entry 1 was evicted, so reading it misses.
    await readTranscriptTail('codex-rollout', files[1]!, { limit: 10 })
    expect(getTailReadCacheStatsForTests()).toEqual({ hits: 2, misses: 34, size: 32 })
  })

  it('bypasses cache for aiden-dir format', async () => {
    const dir = await makeTempDir()
    const sessionDir = path.join(dir, 'aiden-session')
    await mkdir(sessionDir, { recursive: true })
    await writeFile(path.join(sessionDir, 'meta.json'), JSON.stringify({ id: 'aiden-1' }), 'utf8')

    await readTranscriptTail('aiden-dir', sessionDir, { limit: 10 })
    await readTranscriptTail('aiden-dir', sessionDir, { limit: 10 })
    expect(getTailReadCacheStatsForTests()).toEqual({ hits: 0, misses: 0, size: 0 })
  })
})
