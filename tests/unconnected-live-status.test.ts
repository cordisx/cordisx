import http from 'node:http'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CordisXSessionProjection, CordisXSessionSummary } from '../packages/cli/src/contracts.js'
import {
  AGY_LOCAL_PROVIDER_ID,
  AIDEN_LOCAL_PROVIDER_ID,
  type CachedTailProbeEntry,
  CLAUDE_LOCAL_PROVIDER_ID,
  CODEX_HOT_SET_LIMIT,
  LocalMultiRuntimeHistoryCatalog,
  mapAntigravityDbStatus,
  probeAidenSessionStatus,
  probeClaudeJsonlTailStatus,
  probeCodexRolloutTailStatus,
  selectCodexHotSetCandidates,
  UNCONNECTED_ACTIVE_MTIME_WINDOW_MS,
} from '../packages/cli/src/local-history/index.js'
import { MeshAuth } from '../packages/cli/src/mesh/auth.js'
import { generateMeshKeypair } from '../packages/cli/src/mesh/crypto.js'
import type { MeshPeerHttpClient } from '../packages/cli/src/mesh/http-client.js'
import { handleMeshPeerHttpRoutes } from '../packages/cli/src/mesh/http-routes.js'
import type { MeshNodeService } from '../packages/cli/src/mesh/node-service.js'
import type { MeshNodeDescriptor, MeshTaskSummary } from '../packages/cli/src/mesh/protocol-v1.js'
import { MeshPeerProviderConnection } from '../packages/cli/src/providers/mesh-peer-provider.js'
import { MeshPeerReadCache } from '../packages/cli/src/providers/mesh-peer-read-cache.js'

const tempDirs: string[] = []
const servers: http.Server[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function setFileMtime(filePath: string, mtimeMs: number): Promise<void> {
  const ts = new Date(mtimeMs)
  await utimes(filePath, ts, ts)
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function makePeerDescriptor(nodeId: string): MeshNodeDescriptor {
  return {
    schemaVersion: 'mesh/v1',
    meshId: 'mesh_live_status',
    nodeId,
    displayName: 'yijie-mac',
    publicKey: 'ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    groups: [],
    tags: {},
    capabilities: {
      os: 'darwin',
      arch: 'arm64',
      hasDesktopUi: true,
      installedRuntimes: [],
      supportedTransports: ['lan-http'],
    },
    endpoints: [{ transport: 'lan-http', url: 'http://127.0.0.1:19646', priority: 10 }],
    activeSessionCount: 0,
    health: 'healthy',
    observedStateHash: 'hash',
    lastSeenHlc: '1:0000:node_remote',
  }
}

function makeFakeSummary(overrides: Partial<CordisXSessionSummary> = {}): CordisXSessionSummary {
  return {
    contract: 'cordisx.platform-session/v1',
    schemaVersion: 1,
    ref: { providerId: AGY_LOCAL_PROVIDER_ID, remoteSessionId: 'agy-sess-1' },
    hostId: AGY_LOCAL_PROVIDER_ID,
    runtime: 'agy',
    runtimeId: 'agy',
    runtimeLabel: 'Antigravity',
    model: { providerId: AGY_LOCAL_PROVIDER_ID, modelId: 'gemini' },
    cwd: '/repo',
    state: 'active',
    title: 'Live session',
    updatedAt: '2026-12-30T14:00:00.000Z',
    ...overrides,
  }
}

describe('Unconnected live execution status detection', () => {
  describe('Antigravity DB status mapping & catalog integration', () => {
    it('maps running, awaiting-approval, error, interrupted, killed, and idle statuses accurately', () => {
      expect(mapAntigravityDbStatus('CASCADE_RUN_STATUS_RUNNING', 1, 0)).toEqual({
        runState: 'running',
        activeTurn: true,
        lastTurnState: 'in-progress',
        pendingApproval: false,
      })
      expect(mapAntigravityDbStatus('CASCADE_RUN_STATUS_WAITING_FOR_APPROVAL', 1, 0)).toEqual({
        runState: 'awaiting-approval',
        activeTurn: true,
        lastTurnState: 'in-progress',
        pendingApproval: true,
      })
      expect(mapAntigravityDbStatus('CASCADE_RUN_STATUS_ERROR', 0, 0)).toEqual({
        runState: 'error',
        activeTurn: false,
        lastTurnState: 'failed',
        pendingApproval: false,
      })
      expect(mapAntigravityDbStatus('CASCADE_RUN_STATUS_INTERRUPTED', 0, 0)).toEqual({
        runState: 'interrupted',
        activeTurn: false,
        lastTurnState: 'interrupted',
        pendingApproval: false,
      })
      expect(mapAntigravityDbStatus('CASCADE_RUN_STATUS_RUNNING', 1, 1)).toEqual({
        runState: 'interrupted',
        activeTurn: false,
        lastTurnState: 'interrupted',
        pendingApproval: false,
      })
      expect(mapAntigravityDbStatus('CASCADE_RUN_STATUS_IDLE', 0, 0)).toEqual({
        runState: 'idle',
        activeTurn: false,
        pendingApproval: false,
      })
      expect(mapAntigravityDbStatus('', 1, 0)).toEqual({
        runState: 'running',
        activeTurn: true,
        lastTurnState: 'in-progress',
        pendingApproval: false,
      })
    })

    it('reads AGY status from SQLite, promotes the latest turn to in-progress while running, and reflects running -> idle', async () => {
      const root = await makeTempDir('cx-agy-live-')
      const agyHome = path.join(root, '.gemini/antigravity')
      const dbPath = path.join(agyHome, 'conversation_summaries.db')
      const sessionId = '11111111-2222-3333-4444-555555555555'
      const logDir = path.join(agyHome, 'brain', sessionId, '.system_generated', 'logs')
      await mkdir(logDir, { recursive: true })
      const transcriptPath = path.join(logDir, 'transcript.jsonl')
      await writeFile(
        transcriptPath,
        [
          JSON.stringify({
            type: 'USER_INPUT',
            step_index: 1,
            content: '<USER_REQUEST>First prompt</USER_REQUEST>',
            created_at: '2026-12-30T14:00:00.000Z',
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 2,
            status: 'DONE',
            content: 'First answer',
            created_at: '2026-12-30T14:00:05.000Z',
          }),
          JSON.stringify({
            type: 'USER_INPUT',
            step_index: 3,
            content: '<USER_REQUEST>Second prompt</USER_REQUEST>',
            created_at: '2026-12-30T14:01:00.000Z',
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 4,
            status: 'DONE',
            content: 'Intermediate step done',
            created_at: '2026-12-30T14:01:05.000Z',
          }),
        ].join('\n'),
      )

      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT "",
          preview TEXT NOT NULL DEFAULT "",
          last_modified_time TEXT NOT NULL,
          workspace_uris TEXT NOT NULL,
          project_id TEXT NOT NULL DEFAULT "",
          parent_conversation_id TEXT NOT NULL DEFAULT "",
          nesting_depth INTEGER NOT NULL DEFAULT 0,
          group_id TEXT NOT NULL DEFAULT "",
          status TEXT NOT NULL DEFAULT "",
          not_fully_idle INTEGER NOT NULL DEFAULT 0,
          killed INTEGER NOT NULL DEFAULT 0
        );
      `)
      db.prepare(`
        INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sessionId,
        'Running AGY Task',
        'Second prompt',
        '2026-12-30T14:01:05.000Z',
        JSON.stringify(['file:///Users/dev/cordisx']),
        'cordisx',
        '',
        0,
        '',
        'CASCADE_RUN_STATUS_RUNNING',
        1,
        0,
      )
      db.close()

      const catalog = new LocalMultiRuntimeHistoryCatalog({
        antigravityHome: agyHome,
        prewarm: false,
      })

      const listed = await catalog.list()
      expect(listed.ok).toBe(true)
      if (!listed.ok) return
      const row = listed.value.sessions.find(s => s.ref.remoteSessionId === sessionId)
      expect(row).toMatchObject({
        runState: 'running',
        activeTurn: true,
        lastTurnState: 'in-progress',
        pendingApproval: false,
      })

      // Latest page promotes last turn from 'completed' (DONE step) -> 'in-progress'.
      const readRes = await catalog.read({ session: { providerId: AGY_LOCAL_PROVIDER_ID, remoteSessionId: sessionId } })
      expect(readRes?.ok).toBe(true)
      if (!readRes?.ok) return
      expect(readRes.value.runState).toBe('running')
      expect(readRes.value.activeTurn).toBe(true)
      expect(readRes.value.turns.at(-1)?.state).toBe('in-progress')

      // Older page (with beforeCursor) MUST NOT promote an older turn to 'in-progress'.
      const olderRes = await catalog.read({
        session: { providerId: AGY_LOCAL_PROVIDER_ID, remoteSessionId: sessionId },
        limit: 1,
        beforeCursor: readRes.value.nextBeforeCursor ?? `v1:${(await readRes).value.turns.length}`,
      })
      if (olderRes?.ok && olderRes.value.turns.length > 0) {
        expect(olderRes.value.turns.at(-1)?.state).toBe('completed')
      }

      // Transition DB to IDLE -> reflected even when skipEnsureFresh: true is passed on latest read.
      const dbUpdate = new DatabaseSync(dbPath)
      dbUpdate.prepare(
        'UPDATE conversation_summaries SET status = ?, not_fully_idle = ?, last_modified_time = ? WHERE conversation_id = ?',
      ).run('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-30T14:02:00.000Z', sessionId)
      dbUpdate.close()
      await setFileMtime(dbPath, Date.now() + 2000)

      const idleRead = await catalog.read(
        { session: { providerId: AGY_LOCAL_PROVIDER_ID, remoteSessionId: sessionId } },
        { skipEnsureFresh: true },
      )
      expect(idleRead?.ok).toBe(true)
      if (!idleRead?.ok) return
      expect(idleRead.value.runState).toBe('idle')
      expect(idleRead.value.activeTurn).toBe(false)
      expect(idleRead.value.turns.at(-1)?.state).toBe('completed')
    })
  })

  describe('Codex rollout tail probe, zombie immunity, cache expiry & bounded hot set', () => {
    it('classifies unclosed task_started, stale expiry, turn_aborted, task_complete, error, and skips .zst', async () => {
      const dir = await makeTempDir('cx-codex-probe-')
      const nowMs = Date.UTC(2026, 11, 30, 14, 10, 0)
      const cache = new Map<string, CachedTailProbeEntry>()

      const freshRunning = path.join(dir, 'fresh-running.jsonl')
      await writeFile(
        freshRunning,
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }) + '\n',
      )
      await setFileMtime(freshRunning, nowMs - 30_000)
      expect(await probeCodexRolloutTailStatus(freshRunning, { nowMs, cache })).toMatchObject({
        runState: 'running',
        activeTurn: true,
        lastTurnState: 'in-progress',
        pendingApproval: false,
      })

      // Cache hit with nowMs advanced past 3 min auto-downgrades running -> interrupted without file changes!
      expect(
        await probeCodexRolloutTailStatus(freshRunning, {
          nowMs: nowMs + UNCONNECTED_ACTIVE_MTIME_WINDOW_MS + 1_000,
          cache,
        }),
      ).toEqual({
        runState: 'interrupted',
        activeTurn: false,
        lastTurnState: 'interrupted',
        pendingApproval: false,
      })

      const aborted = path.join(dir, 'aborted.jsonl')
      await writeFile(
        aborted,
        [
          JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't1' } }),
        ].join('\n'),
      )
      await setFileMtime(aborted, nowMs - 10_000)
      expect(await probeCodexRolloutTailStatus(aborted, { nowMs, cache })).toEqual({
        runState: 'interrupted',
        activeTurn: false,
        lastTurnState: 'interrupted',
        pendingApproval: false,
      })

      const completed = path.join(dir, 'completed.jsonl')
      await writeFile(
        completed,
        [
          JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } }),
        ].join('\n'),
      )
      await setFileMtime(completed, nowMs - 10_000)
      expect(await probeCodexRolloutTailStatus(completed, { nowMs, cache })).toEqual({
        runState: 'idle',
        activeTurn: false,
        lastTurnState: 'completed',
        pendingApproval: false,
      })

      const errored = path.join(dir, 'errored.jsonl')
      await writeFile(
        errored,
        [
          JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'error', message: 'boom' } }),
        ].join('\n'),
      )
      await setFileMtime(errored, nowMs - 10_000)
      expect(await probeCodexRolloutTailStatus(errored, { nowMs, cache })).toEqual({
        runState: 'error',
        activeTurn: false,
        lastTurnState: 'failed',
        pendingApproval: false,
      })

      const compressed = path.join(dir, 'archived.jsonl.zst')
      await writeFile(compressed, 'zstd-bytes')
      await setFileMtime(compressed, nowMs - 10_000)
      expect(await probeCodexRolloutTailStatus(compressed, { nowMs, cache })).toBeUndefined()

      // Legacy/simplified rollouts with user_message/agent_message and no task_started must NOT falsely report running.
      const legacyNoLifecycle = path.join(dir, 'legacy.jsonl')
      await writeFile(
        legacyNoLifecycle,
        [
          JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Hi' } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'Hello' } }),
        ].join('\n') + '\n',
      )
      await setFileMtime(legacyNoLifecycle, nowMs - 5_000)
      expect(await probeCodexRolloutTailStatus(legacyNoLifecycle, { nowMs, cache })).toBeUndefined()
    })

    it('enforces bounded hot set (<= 20 non-archived plain JSONL updated within 10 min) and ignores zombie SQLite inProgress rows', async () => {
      const root = await makeTempDir('cx-codex-hotset-')
      const codexHome = path.join(root, '.codex')
      const sessionsDir = path.join(codexHome, 'sessions/2026/12/30')
      await mkdir(sessionsDir, { recursive: true })
      const nowMs = Date.UTC(2026, 11, 30, 14, 30, 0)

      const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'))
      db.exec(`
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          rollout_path TEXT,
          created_at INTEGER,
          updated_at INTEGER,
          updated_at_ms INTEGER,
          model_provider TEXT,
          cwd TEXT,
          title TEXT,
          archived INTEGER DEFAULT 0
        );
      `)

      // Create 25 recent non-archived sessions + 1 archived + 1 old + 1 .zst.
      for (let i = 0; i < 25; i += 1) {
        const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
        const file = path.join(sessionsDir, `rollout-${id}.jsonl`)
        await writeFile(
          file,
          JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: `t-${i}` } }) + '\n',
        )
        const ts = nowMs - (25 - i) * 5_000 // i=24 newest, i=0 oldest (still within 10 min)
        await setFileMtime(file, ts)
        db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          id,
          file,
          Math.floor(ts / 1000),
          Math.floor(ts / 1000),
          ts,
          'openai',
          '/repo',
          `Hot ${i}`,
          0,
        )
      }

      const archivedId = 'aaaaaaaa-0000-4000-8000-000000000001'
      const archivedFile = path.join(sessionsDir, `rollout-${archivedId}.jsonl`)
      await writeFile(
        archivedFile,
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'ta' } }) + '\n',
      )
      await setFileMtime(archivedFile, nowMs - 1_000)
      db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        archivedId,
        archivedFile,
        Math.floor(nowMs / 1000),
        Math.floor(nowMs / 1000),
        nowMs - 1_000,
        'openai',
        '/repo',
        'Archived running',
        1,
      )
      db.close()

      // Seed zombie thread_history_1.sqlite with inProgress row for the completed session below.
      const zombieDb = new DatabaseSync(path.join(codexHome, 'thread_history_1.sqlite'))
      zombieDb.exec('CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, status TEXT);')
      zombieDb.prepare('INSERT INTO thread_turns VALUES (?, ?, ?)').run(
        '00000000-0000-4000-8000-000000000024',
        'old-crash-turn',
        'inProgress',
      )
      zombieDb.close()

      // Overwrite newest session (i=24) with task_complete so zombie DB MUST be ignored.
      const newestId = '00000000-0000-4000-8000-000000000024'
      const newestFile = path.join(sessionsDir, `rollout-${newestId}.jsonl`)
      await writeFile(
        newestFile,
        [
          JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't-24' } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't-24' } }),
        ].join('\n') + '\n',
      )
      await setFileMtime(newestFile, nowMs - 2_000)

      let fakeNow = nowMs
      const catalog = new LocalMultiRuntimeHistoryCatalog({
        codexHome,
        now: () => fakeNow,
        prewarm: false,
      })

      const indexed = await catalog.listIndexedSessions()
      const hotCandidates = selectCodexHotSetCandidates(indexed, fakeNow)
      expect(hotCandidates).toHaveLength(CODEX_HOT_SET_LIMIT)
      expect(hotCandidates.some(s => s.remoteSessionId === archivedId)).toBe(false)

      const newest = indexed.find(s => s.remoteSessionId === newestId)
      expect(newest?.runState).toBe('idle')
      expect(newest?.activeTurn).toBe(false)

      const secondNewest = indexed.find(s => s.remoteSessionId === '00000000-0000-4000-8000-000000000023')
      expect(secondNewest?.runState).toBe('running')
      expect(secondNewest?.activeTurn).toBe(true)

      // Oldest 5 sessions (i=0..4) fall outside top 20 hot set -> NOT probed.
      const outsideHotSet = indexed.find(s => s.remoteSessionId === '00000000-0000-4000-8000-000000000000')
      expect(outsideHotSet?.runState).toBeUndefined()
      expect(outsideHotSet?.activeTurn).toBeUndefined()

      // Advance fake clock past 3 min -> cache MUST expire and downgrade running -> interrupted!
      fakeNow = nowMs + UNCONNECTED_ACTIVE_MTIME_WINDOW_MS + 10_000
      const afterExpiry = await catalog.list({ limit: 30 })
      expect(afterExpiry.ok).toBe(true)
      if (!afterExpiry.ok) return
      const expiredSession = afterExpiry.value.sessions.find(
        s => s.ref.remoteSessionId === '00000000-0000-4000-8000-000000000023',
      )
      expect(expiredSession?.runState).toBe('interrupted')
      expect(expiredSession?.activeTurn).toBe(false)
    })
  })

  describe('Claude Code & Aiden live status probes and cache expiry', () => {
    it('probes Claude JSONL tails only within 3 min and detects appended trailing user message / unmatched tool_use / end_turn', async () => {
      const root = await makeTempDir('cx-claude-live-')
      const projDir = path.join(root, '.claude/projects/demo')
      await mkdir(projDir, { recursive: true })
      const sessionId = 'claude-live-001'
      const jsonl = path.join(projDir, `${sessionId}.jsonl`)
      const nowMs = Date.UTC(2026, 11, 30, 14, 40, 0)

      await writeFile(
        jsonl,
        [
          JSON.stringify({
            type: 'user',
            cwd: '/repo',
            message: { role: 'user', content: 'Hello Claude' },
          }),
          JSON.stringify({
            type: 'assistant',
            message: {
              role: 'assistant',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'Done!' }],
            },
          }),
          JSON.stringify({
            type: 'user',
            isSidechain: true,
            message: { role: 'user', content: 'Sidechain note' },
          }),
        ].join('\n') + '\n',
      )
      await setFileMtime(jsonl, nowMs - 20_000)

      expect(await probeClaudeJsonlTailStatus(jsonl, { nowMs })).toEqual({
        runState: 'idle',
        activeTurn: false,
        lastTurnState: 'completed',
        pendingApproval: false,
      })

      let fakeNow = nowMs
      const catalog = new LocalMultiRuntimeHistoryCatalog({
        claudeHome: path.join(root, '.claude'),
        now: () => fakeNow,
        prewarm: false,
      })
      const initial = await catalog.list()
      expect(initial.ok).toBe(true)
      if (!initial.ok) return
      expect(initial.value.sessions[0]?.runState).toBe('idle')

      // Append an unmatched tool_use assistant message (parent dir mtime unchanged!).
      await writeFile(
        jsonl,
        [
          JSON.stringify({
            type: 'user',
            cwd: '/repo',
            message: { role: 'user', content: 'Run tests' },
          }),
          JSON.stringify({
            type: 'assistant',
            message: {
              role: 'assistant',
              stop_reason: 'tool_use',
              content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { cmd: 'npm test' } }],
            },
          }),
        ].join('\n') + '\n',
      )
      await setFileMtime(jsonl, nowMs - 5_000)

      const running = await catalog.list()
      expect(running.ok).toBe(true)
      if (!running.ok) return
      const runningRow = running.value.sessions.find(s => s.ref.providerId === CLAUDE_LOCAL_PROVIDER_ID)
      expect(runningRow?.runState).toBe('running')
      expect(runningRow?.activeTurn).toBe(true)

      // Advance clock past 3 min -> auto-expires running!
      fakeNow = nowMs + UNCONNECTED_ACTIVE_MTIME_WINDOW_MS + 10_000
      const expired = await catalog.list()
      expect(expired.ok).toBe(true)
      if (!expired.ok) return
      const expiredRow = expired.value.sessions.find(s => s.ref.providerId === CLAUDE_LOCAL_PROVIDER_ID)
      expect(expiredRow?.runState).toBe('idle')
      expect(expiredRow?.activeTurn).toBe(false)
      expect(expiredRow?.pendingApproval).toBe(false)
    })

    it('probes Aiden task-*.json only within 3 min and auto-expires stale in_progress', async () => {
      const root = await makeTempDir('cx-aiden-live-')
      const aidenHome = path.join(root, '.aiden')
      const sessionId = '22222222-3333-4444-5555-666666666666'
      const taskDir = path.join(aidenHome, 'tasks', sessionId)
      await mkdir(taskDir, { recursive: true })
      const taskFile = path.join(taskDir, 'task-1.json')
      const nowMs = Date.UTC(2026, 11, 30, 14, 50, 0)

      await writeFile(
        taskFile,
        JSON.stringify({ id: '1', subject: 'Build feature', description: 'Working', status: 'in_progress' }),
      )
      await setFileMtime(taskFile, nowMs - 15_000)

      expect(await probeAidenSessionStatus(taskDir, { nowMs })).toMatchObject({
        runState: 'running',
        activeTurn: true,
        lastTurnState: 'in-progress',
        pendingApproval: false,
      })

      let fakeNow = nowMs
      const catalog = new LocalMultiRuntimeHistoryCatalog({
        aidenHome,
        now: () => fakeNow,
        prewarm: false,
      })
      const running = await catalog.list()
      expect(running.ok).toBe(true)
      if (!running.ok) return
      expect(running.value.sessions.find(s => s.ref.providerId === AIDEN_LOCAL_PROVIDER_ID)).toMatchObject({
        runState: 'running',
        activeTurn: true,
      })

      // Update task-1.json to completed without touching parent tasks/ mtime.
      await writeFile(
        taskFile,
        JSON.stringify({ id: '1', subject: 'Build feature', description: 'Done', status: 'completed' }),
      )
      await setFileMtime(taskFile, nowMs - 5_000)
      const done = await catalog.list()
      expect(done.ok).toBe(true)
      if (!done.ok) return
      expect(done.value.sessions.find(s => s.ref.providerId === AIDEN_LOCAL_PROVIDER_ID)).toMatchObject({
        runState: 'idle',
        activeTurn: false,
      })

      // Reset to in_progress and expire clock past 3 min.
      await writeFile(
        taskFile,
        JSON.stringify({ id: '1', subject: 'Build feature', description: 'Stale', status: 'in_progress' }),
      )
      await setFileMtime(taskFile, nowMs - 1_000)
      const runningAgain = await catalog.list()
      expect(runningAgain.ok && runningAgain.value.sessions[0]?.runState).toBe('running')

      fakeNow = nowMs + UNCONNECTED_ACTIVE_MTIME_WINDOW_MS + 10_000
      const expired = await catalog.list()
      expect(expired.ok).toBe(true)
      if (!expired.ok) return
      expect(expired.value.sessions[0]?.runState).toBe('idle')
      expect(expired.value.sessions[0]?.activeTurn).toBe(false)
      expect(expired.value.sessions[0]?.pendingApproval).toBe(false)
    })
  })

  describe('enrichSummary() and Mesh passthrough', () => {
    it('enrichSummary propagates disk live status when live summary omits it, and respects explicit live status', async () => {
      const root = await makeTempDir('cx-enrich-live-')
      const agyHome = path.join(root, '.gemini/antigravity')
      await mkdir(agyHome, { recursive: true })
      const db = new DatabaseSync(path.join(agyHome, 'conversation_summaries.db'))
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          last_modified_time TEXT,
          workspace_uris TEXT,
          project_id TEXT,
          parent_conversation_id TEXT,
          nesting_depth INTEGER,
          group_id TEXT,
          status TEXT,
          not_fully_idle INTEGER,
          killed INTEGER
        );
      `)
      db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'agy-sess-1',
        'Enriched AGY',
        'Preview',
        '2026-12-30T14:00:00.000Z',
        JSON.stringify(['file:///repo']),
        'repo',
        '',
        0,
        '',
        'CASCADE_RUN_STATUS_RUNNING',
        1,
        0,
      )
      db.close()

      const catalog = new LocalMultiRuntimeHistoryCatalog({ antigravityHome: agyHome, prewarm: false })
      await catalog.ensureFresh()

      const propagated = catalog.enrichSummary(makeFakeSummary())
      expect(propagated).toMatchObject({
        runState: 'running',
        activeTurn: true,
        lastTurnState: 'in-progress',
        pendingApproval: false,
      })

      const overridden = catalog.enrichSummary(makeFakeSummary({
        runState: 'idle',
        activeTurn: false,
        pendingApproval: false,
      }))
      expect(overridden).toMatchObject({
        runState: 'idle',
        activeTurn: false,
        pendingApproval: false,
      })
      expect(overridden.lastTurnState).toBeUndefined()

      // Partial live override `{ runState: 'idle' }` MUST NOT inherit stale activeTurn/pendingApproval/lastTurnState.
      const idleOnlyOverride = catalog.enrichSummary(makeFakeSummary({ runState: 'idle' }))
      expect(idleOnlyOverride.runState).toBe('idle')
      expect(idleOnlyOverride.activeTurn).toBeUndefined()
      expect(idleOnlyOverride.lastTurnState).toBeUndefined()
      expect(idleOnlyOverride.pendingApproval).toBeUndefined()
    })

    it('passes runState, activeTurn, lastTurnState, and pendingApproval across /mesh/v1/tasks/list and /mesh/v1/tasks/read', async () => {
      const nodeA = generateMeshKeypair()
      const nodeB = generateMeshKeypair()
      const meshId = 'mesh_live_test'
      const authA = new MeshAuth({
        meshId,
        nodeId: nodeA.nodeId,
        publicKey: nodeA.publicKey,
        privateKey: nodeA.privateKeyObject,
        resolvePeerPublicKey: id => (id === nodeB.nodeId ? nodeB.publicKey : undefined),
        isNodeRevoked: () => false,
      })
      const authB = new MeshAuth({
        meshId,
        nodeId: nodeB.nodeId,
        publicKey: nodeB.publicKey,
        privateKey: nodeB.privateKeyObject,
        resolvePeerPublicKey: id => (id === nodeA.nodeId ? nodeA.publicKey : undefined),
        isNodeRevoked: () => false,
      })

      const runningSummary = makeFakeSummary({
        runState: 'awaiting-approval',
        activeTurn: true,
        lastTurnState: 'in-progress',
        pendingApproval: true,
      })
      const runningProjection: CordisXSessionProjection = {
        ...runningSummary,
        turns: [{ id: 't1', state: 'in-progress', items: [] }],
        historySource: 'raw-transcript',
      }

      const fakeService = {
        getAuth: () => authB,
        getZoneRuntime: () => undefined,
        verifyInboundHttpRequest: (req: {
          method: string
          pathAndQuery: string
          headers: Record<string, string | string[] | undefined>
          rawBody: Buffer
        }) => {
          const verified = authB.verifyHttpRequest(req)
          return verified.ok ? { ...verified, auth: authB, registry: { getLinkPolicySync: () => undefined } } : verified
        },
        resolveItemZones: () => [],
        getLocalTaskBridge: () => ({
          providerStatuses: () => [{ providerId: AGY_LOCAL_PROVIDER_ID, displayName: 'AGY', state: 'ready' }],
          listTasks: async () => ({
            ok: true as const,
            value: {
              contract: 'cordisx.platform-session-page/v1' as const,
              schemaVersion: 1 as const,
              query: {},
              snapshotId: 'snap-1',
              sessions: [runningSummary],
            },
          }),
          readTask: async () => ({ ok: true as const, value: runningProjection }),
        }),
      } as unknown as MeshNodeService

      const server = http.createServer(async (req, res) => {
        try {
          const handled = await handleMeshPeerHttpRoutes({ request: req, response: res, service: fakeService })
          if (!handled) {
            res.statusCode = 404
            res.end()
          }
        } catch (err) {
          res.statusCode = 500
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.stack : String(err) }))
        }
      })
      servers.push(server)
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const addr = server.address() as { port: number }
      const baseUrl = `http://127.0.0.1:${addr.port}`

      const peer = makePeerDescriptor(nodeB.nodeId)
      const httpClient: MeshPeerHttpClient = {
        requestPeerJson: async ({ method, pathAndQuery, body, principalAssertion }) => {
          const rawBody = body ? JSON.stringify(body) : ''
          const signedHeaders = authA.signHttpRequest({ method, pathAndQuery, body: rawBody })
          const res = await fetch(`${baseUrl}${pathAndQuery}`, {
            method,
            headers: {
              ...signedHeaders,
              'content-type': 'application/json',
              ...(principalAssertion ? { 'x-mesh-assertion': JSON.stringify(principalAssertion) } : {}),
            },
            ...(rawBody ? { body: rawBody } : {}),
          })
          const data = await res.json()
          return { ok: res.ok, status: res.status, data }
        },
      } as unknown as MeshPeerHttpClient

      // Raw HTTP verification of /mesh/v1/tasks/list `sessions` + `fullSessions`.
      const listRaw = await httpClient.requestPeerJson<{
        sessions: MeshTaskSummary[]
        fullSessions: CordisXSessionSummary[]
      }>({
        peer,
        method: 'POST',
        pathAndQuery: '/mesh/v1/tasks/list',
        body: {
          schemaVersion: 'mesh/v1',
          assertion: authA.signPrincipalAssertion({
            kind: 'owner',
            accountId: 'owner',
            role: 'admin',
            displayName: 'Owner',
          }),
        },
      })
      expect(listRaw.ok, JSON.stringify(listRaw)).toBe(true)
      expect(listRaw.data?.sessions[0]).toMatchObject({
        status: 'running',
        runState: 'awaiting-approval',
        activeTurn: true,
        lastTurnState: 'in-progress',
        pendingApproval: true,
      })
      expect(listRaw.data?.fullSessions[0]).toMatchObject({
        runState: 'awaiting-approval',
        activeTurn: true,
        lastTurnState: 'in-progress',
        pendingApproval: true,
      })

      // End-to-end verification through MeshPeerProviderConnection.
      const conn = new MeshPeerProviderConnection({
        peer,
        remoteProviderId: AGY_LOCAL_PROVIDER_ID,
        runtimeId: 'agy',
        getPeerDescriptor: () => peer,
        getAuth: () => authA,
        httpClient,
      })
      const listRes = await conn.listSessions({ limit: 10 })
      expect(listRes.ok).toBe(true)
      if (!listRes.ok) return
      expect(listRes.value.sessions[0]).toMatchObject({
        runState: 'awaiting-approval',
        activeTurn: true,
        lastTurnState: 'in-progress',
        pendingApproval: true,
      })

      const readRes = await conn.readSession({ providerId: conn.providerId, remoteSessionId: 'agy-sess-1' })
      expect(readRes.ok).toBe(true)
      if (!readRes.ok) return
      expect(readRes.value).toMatchObject({
        runState: 'awaiting-approval',
        activeTurn: true,
        lastTurnState: 'in-progress',
        pendingApproval: true,
      })
      expect(readRes.value.turns[0]?.state).toBe('in-progress')

      // MeshPeerReadCache fingerprint triggers onSessionsUpdated on live status transitions alone.
      let nowMs = 1_000
      const onSessionsUpdated = vi.fn()
      const cache = new MeshPeerReadCache({
        now: () => nowMs,
        sessionsFreshTtlMs: 100,
        sessionsStaleTtlMs: 10_000,
        onSessionsUpdated,
      })
      await cache.listPeerSessions('k', async () => ({
        ok: true,
        status: 200,
        data: {
          schemaVersion: 'mesh/v1',
          ok: true,
          nodeId: nodeB.nodeId,
          sessions: [],
          fullSessions: [makeFakeSummary({ runState: 'running', activeTurn: true, pendingApproval: false })],
        },
      }))
      nowMs = 1_500
      await cache.listPeerSessions('k', async () => ({
        ok: true,
        status: 200,
        data: {
          schemaVersion: 'mesh/v1',
          ok: true,
          nodeId: nodeB.nodeId,
          sessions: [],
          fullSessions: [makeFakeSummary({ runState: 'idle', activeTurn: false, pendingApproval: false })],
        },
      }))
      await vi.waitFor(() => {
        expect(onSessionsUpdated).toHaveBeenCalledTimes(1)
      }, { timeout: 1_000 })
    })
  })
})
