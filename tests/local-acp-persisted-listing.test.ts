import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { listServicePlatformTasks } from '../packages/cli/src/cli/service-local-history-router.js'
import { LocalMultiRuntimeHistoryCatalog } from '../packages/cli/src/local-history/index.js'
import { readPersistedLocalAcpSessions } from '../packages/cli/src/providers/local-acp-retained.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('readPersistedLocalAcpSessions', () => {
  it('recovers Platform-owned ACP sessions and collects shadowed agy native IDs', async () => {
    const root = await makeTempDir('cx-acp-persisted-')
    const serviceId = 'fm-aiden'
    const hashPrefix = createHash('sha256').update(serviceId).digest('hex').slice(0, 24)
    const managedDir = path.join(root, `agy-${hashPrefix}`)
    const nativeDir = path.join(root, 'agy')
    await mkdir(managedDir, { recursive: true })
    await mkdir(nativeDir, { recursive: true })

    const managedSessionId = 'cx-acp-491fee25-b496-454b-ad60-c4d273845c5f'
    const managedTurnId = 'cx-turn-11111111-1111-4111-8111-111111111111'
    const managedNativeId = '4a0bc25a-3e64-44fb-9061-a450ef5eb7ef'
    await writeFile(
      path.join(managedDir, 'sessions.json'),
      JSON.stringify({
        contract: 'cordisx.channel-conversation-store/v1',
        schemaVersion: 4,
        externalSessions: {
          [managedSessionId]: {
            id: managedSessionId,
            runtime: 'agy',
            providerId: serviceId,
            model: 'fm-test/gemini-4-neon',
            cwd: '/Users/dev/miniapp-mono',
            nativeId: managedNativeId,
            state: 'ready',
          },
        },
        externalTurns: {
          [managedTurnId]: {
            id: managedTurnId,
            sessionId: managedSessionId,
            operationId: 'op-1',
            inputText: '你好',
            state: 'completed',
            text: '你好！有什么我可以帮你的？',
          },
        },
      }),
      'utf8',
    )

    const nativeSessionId = 'cx-acp-91e17695-76fc-4567-9c23-6bf3e972e713'
    const nativeTurnId = 'cx-turn-22222222-2222-4222-8222-222222222222'
    const nativeAgyId = '470b79df-c5fb-4bd3-897c-74d99b9ccce2'
    await writeFile(
      path.join(nativeDir, 'sessions.json'),
      JSON.stringify({
        contract: 'cordisx.channel-conversation-store/v1',
        schemaVersion: 5,
        externalSessions: {
          [nativeSessionId]: {
            id: nativeSessionId,
            runtime: 'agy',
            providerId: 'native:agy',
            model: 'gemini-4-neon',
            effort: 'high',
            cwd: '/tmp',
            nativeId: nativeAgyId,
            state: 'ready',
          },
        },
        externalTurns: {
          [nativeTurnId]: {
            id: nativeTurnId,
            sessionId: nativeSessionId,
            operationId: 'op-2',
            inputText: 'hi native',
            state: 'completed',
            text: 'hello',
          },
        },
      }),
      'utf8',
    )

    const scan = await readPersistedLocalAcpSessions(root)
    expect(scan.shadowedAgyNativeIds.has(managedNativeId)).toBe(true)
    expect(scan.shadowedAgyNativeIds.has(nativeAgyId)).toBe(true)

    const managed = scan.sessions.find(s => s.ref.remoteSessionId === managedSessionId)
    expect(managed).toMatchObject({
      ref: { providerId: 'acp-agy-fm-aiden', remoteSessionId: managedSessionId },
      hostId: 'acp-agy-fm-aiden',
      runtimeId: 'agy',
      runtime: 'agy',
      runtimeLabel: 'AGY',
      model: { providerId: 'acp-agy-fm-aiden', modelId: 'fm-test/gemini-4-neon' },
      state: 'active',
      cwd: '/Users/dev/miniapp-mono',
      projectName: 'miniapp-mono',
      title: '你好',
    })
    expect(managed?.updatedAt).toBeTruthy()

    const native = scan.sessions.find(s => s.ref.remoteSessionId === nativeSessionId)
    expect(native).toMatchObject({
      ref: { providerId: 'agy-local', remoteSessionId: nativeSessionId },
      runtimeId: 'agy',
      reasoningEffort: 'high',
      title: 'hi native',
      projectName: 'tmp',
    })
  })

  it('suppresses shadowed agy-local rows while surfacing persisted acp-agy sessions', async () => {
    const fakeHome = await makeTempDir('cx-agy-home-')
    const agyDbDir = path.join(fakeHome, '.gemini', 'antigravity')
    await mkdir(agyDbDir, { recursive: true })

    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path.join(agyDbDir, 'conversation_summaries.db'))
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        preview TEXT NOT NULL DEFAULT "",
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time DATETIME NOT NULL,
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT "",
        source TEXT NOT NULL DEFAULT "",
        project_id TEXT NOT NULL DEFAULT "",
        agent_name TEXT NOT NULL DEFAULT "",
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        battle_id TEXT NOT NULL DEFAULT "",
        winning_conversation_id TEXT NOT NULL DEFAULT "",
        not_fully_idle NUMERIC NOT NULL DEFAULT false,
        killed NUMERIC NOT NULL DEFAULT false,
        last_user_input_time DATETIME NOT NULL,
        last_user_input_step_index INTEGER NOT NULL DEFAULT -1,
        app_data_dir TEXT NOT NULL DEFAULT "",
        raw_summary BLOB,
        group_id TEXT NOT NULL DEFAULT ""
      );
    `)
    const stmt = db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, last_user_input_time, workspace_uris) VALUES (?, ?, ?, ?, ?)',
    )
    const now = new Date()
    const earlier = new Date(now.getTime() - 1000)
    const shadowedId = '4a0bc25a-3e64-44fb-9061-a450ef5eb7ef'
    const independentId = '99999999-9999-4999-8999-999999999999'
    stmt.run(
      shadowedId,
      '你好',
      now.toISOString(),
      now.toISOString(),
      JSON.stringify(['file:///Users/dev/miniapp-mono']),
    )
    stmt.run(
      independentId,
      '你好 independent',
      earlier.toISOString(),
      earlier.toISOString(),
      JSON.stringify(['file:///Users/dev/other']),
    )
    db.close()

    const catalog = new LocalMultiRuntimeHistoryCatalog({
      antigravityHome: agyDbDir,
      prewarm: false,
    })

    const persistedSessionId = 'cx-acp-491fee25-b496-454b-ad60-c4d273845c5f'
    const page = await listServicePlatformTasks({
      localHistory: catalog,
      query: { searchTerm: '你好', limit: 20 },
      externalSummaries: () => [{
        contract: 'cordisx.platform-session/v1',
        schemaVersion: 1,
        ref: { providerId: 'acp-agy-fm-aiden', remoteSessionId: persistedSessionId },
        hostId: 'acp-agy-fm-aiden',
        runtimeId: 'agy',
        runtime: 'agy',
        runtimeLabel: 'AGY',
        model: { providerId: 'acp-agy-fm-aiden', modelId: 'fm-test/gemini-4-neon' },
        state: 'active',
        cwd: '/Users/dev/miniapp-mono',
        projectName: 'miniapp-mono',
        title: '你好',
        updatedAt: now.toISOString(),
      }],
      shadowedAgyNativeIds: new Set([shadowedId]),
      activeMeshProviderIds: () => [],
      warmFleetInBackground: () => undefined,
      fallbackList: async () => ({
        ok: true,
        value: { contract: 'cordisx.platform-session-page/v1', schemaVersion: 1, query: {}, sessions: [] },
      }),
    })

    expect(page.ok).toBe(true)
    if (!page.ok) return
    const refs = page.value.sessions.map(s => `${s.ref.providerId}::${s.ref.remoteSessionId}`)
    expect(refs).toContain(`acp-agy-fm-aiden::${persistedSessionId}`)
    expect(refs).not.toContain(`agy-local::${shadowedId}`)
    expect(refs).toContain(`agy-local::${independentId}`)
  })
})
