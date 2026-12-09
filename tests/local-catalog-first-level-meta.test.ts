import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  executeServiceTaskRequest,
  parseServiceTaskRequest,
} from '../packages/cli/src/cli/service-renderer-task-operations.js'
import { LocalMultiRuntimeHistoryCatalog } from '../packages/cli/src/local-history/index.js'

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

describe('First-level catalog metadata & targeted per-group/project paging', () => {
  it('returns complete nativeGroups, nativeProjects (including derived & Aiden), sessionCounts, and ungroupedCount on page 1 without pulling all rows', async () => {
    const root = await makeTempDir('cx-first-level-meta-')
    const codexHome = path.join(root, '.codex')
    const aidenHome = path.join(root, '.aiden')
    const cacheDir = path.join(root, 'cache')
    await mkdir(codexHome, { recursive: true })

    const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'))
    db.exec(`
      CREATE TABLE thread_sections (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL);
      CREATE TABLE project_roots (project_id TEXT NOT NULL, position INTEGER NOT NULL, path TEXT NOT NULL);
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        model_provider TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        model TEXT,
        recency_at_ms INTEGER NOT NULL DEFAULT 0,
        name TEXT,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        thread_section_id TEXT,
        section_position INTEGER,
        project_id TEXT
      );
    `)
    db.prepare('INSERT INTO thread_sections VALUES (?, ?)').run('sec-pinned', 'Pinned')
    db.prepare('INSERT INTO thread_sections VALUES (?, ?)').run('sec-game', 'Game')
    db.prepare('INSERT INTO thread_sections VALUES (?, ?)').run('sec-empty', 'EmptySection')
    db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run('proj-reg', 'registered-repo', 0)
    db.prepare('INSERT INTO project_roots VALUES (?, ?, ?)').run('proj-reg', 0, '/Users/dev/registered-repo')

    const insert = db.prepare(`
      INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    // Pinned thread (always included on page 1).
    insert.run(
      'pin-1',
      '/tmp/pin-1.jsonl',
      100,
      100,
      'openai',
      '/Users/dev/registered-repo',
      'Pinned One',
      0,
      'gpt-5',
      9_000_000,
      'Pinned One',
      1,
      'sec-pinned',
      0,
      'proj-reg',
    )
    // Two newest regular threads (these occupy page 1 when limit=2).
    insert.run(
      'recent-1',
      '/tmp/r1.jsonl',
      200,
      200,
      'openai',
      '/tmp/scratch',
      'Recent One',
      0,
      'gpt-5',
      8_000_000,
      'Recent One',
      0,
      null,
      null,
      null,
    )
    insert.run(
      'recent-2',
      '/tmp/r2.jsonl',
      190,
      190,
      'openai',
      '/tmp/scratch',
      'Recent Two',
      0,
      'gpt-5',
      7_000_000,
      'Recent Two',
      0,
      null,
      null,
      null,
    )
    // Older ungrouped thread beyond page 1.
    insert.run(
      'recent-3',
      '/tmp/r3.jsonl',
      180,
      180,
      'openai',
      '/tmp/scratch',
      'Recent Three',
      0,
      'gpt-5',
      1_500_000,
      'Recent Three',
      0,
      null,
      null,
      null,
    )
    // Older threads in `Game` section (also have cwd under registered-repo -> belong to Game in custom mode, registered-repo in project mode).
    insert.run(
      'game-1',
      '/tmp/g1.jsonl',
      150,
      150,
      'openai',
      '/Users/dev/registered-repo',
      'Game Thread 1',
      0,
      'gpt-5',
      5_000_000,
      'Game Thread 1',
      0,
      'sec-game',
      1,
      'proj-reg',
    )
    insert.run(
      'game-2',
      '/tmp/g2.jsonl',
      140,
      140,
      'openai',
      '/Users/dev/registered-repo',
      'Game Thread 2',
      0,
      'gpt-5',
      4_000_000,
      'Game Thread 2',
      0,
      'sec-game',
      2,
      'proj-reg',
    )
    // Older thread directly in registered-repo (no thread_section_id).
    insert.run(
      'reg-direct-1',
      '/tmp/rd1.jsonl',
      130,
      130,
      'openai',
      '/Users/dev/registered-repo',
      'Registered Direct',
      0,
      'gpt-5',
      3_000_000,
      'Registered Direct',
      0,
      null,
      null,
      'proj-reg',
    )
    // Older thread in an UNREGISTERED cwd-derived Codex project!
    insert.run(
      'derived-1',
      '/tmp/d1.jsonl',
      120,
      120,
      'openai',
      '/Users/dev/older-derived-repo',
      'Derived Repo Thread',
      0,
      'gpt-5',
      2_000_000,
      'Derived Repo Thread',
      0,
      null,
      null,
      null,
    )
    db.close()

    // Older Aiden session in its own project.
    const aidenId = 'a1b2c3d4-0000-4000-8000-000000000001'
    const aidenLogDir = path.join(aidenHome, 'log', aidenId)
    await mkdir(aidenLogDir, { recursive: true })
    const aidenAgentLog = path.join(aidenLogDir, 'agent.log')
    const aidenPrompts = path.join(aidenLogDir, 'prompts.json')
    await writeFile(
      aidenAgentLog,
      `[2026-12-01 00:00:00] [INFO] [session:${aidenId}] [cwd:/Users/dev/aiden-only-repo] Ready\n`,
    )
    await writeFile(
      aidenPrompts,
      JSON.stringify([{
        model_name: 'gpt-5',
        prompts: [{ role: 'human', content: 'Aiden project session' }],
      }]),
    )
    const oldDate = new Date(1_000_000)
    await utimes(aidenAgentLog, oldDate, oldDate)
    await utimes(aidenPrompts, oldDate, oldDate)

    const catalog = new LocalMultiRuntimeHistoryCatalog({
      cacheDirectory: cacheDir,
      codexHome,
      aidenHome,
      prewarm: false,
    })

    // Request ONLY 2 regular sessions on Page 1 (+1 pinned = 3 sessions returned, far fewer than all 9!).
    const page1 = await catalog.list({ limit: 2, includePinned: true })
    expect(page1.ok).toBe(true)
    if (!page1.ok) return

    expect(page1.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['pin-1', 'recent-1', 'recent-2'])
    expect(page1.value.nextCursor).toBeTruthy()
    expect(page1.value.ungroupedCount).toBe(3)

    // Complete first-level nativeGroups with exact active unpinned sessionCounts!
    expect(page1.value.nativeGroups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Game', sessionCount: 2 }),
        expect.objectContaining({ name: 'EmptySection', sessionCount: 0 }),
      ]),
    )

    // Complete first-level nativeProjects including registered, cwd-derived Codex, AND Aiden projects!
    expect(page1.value.nativeProjects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'registered-repo', sessionCount: 1, totalSessionCount: 3 }),
        expect.objectContaining({
          name: 'older-derived-repo',
          rootPath: '/Users/dev/older-derived-repo',
          sessionCount: 1,
          totalSessionCount: 1,
        }),
        expect.objectContaining({
          name: 'aiden-only-repo',
          rootPath: '/Users/dev/aiden-only-repo',
          sessionCount: 1,
          totalSessionCount: 1,
        }),
      ]),
    )

    // Targeted per-group / per-project / ungrouped server filtering returns exact slices with cursor paging!
    const gamePage = await catalog.list({ groupName: 'Game', includePinned: false, limit: 1 })
    expect(gamePage.ok && gamePage.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['game-1'])
    expect(gamePage.ok && Boolean(gamePage.value.nextCursor)).toBe(true)
    if (gamePage.ok && gamePage.value.nextCursor) {
      const gamePage2 = await catalog.list({
        groupName: 'Game',
        includePinned: false,
        limit: 1,
        cursor: gamePage.value.nextCursor,
      })
      expect(gamePage2.ok && gamePage2.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['game-2'])
      expect(gamePage2.ok && gamePage2.value.nextCursor).toBeUndefined()
    }

    // Custom-mode project filter (`projectName + ungroupedOnly: true`) excludes native-group sessions and pinned sessions!
    const regCustomPage = await catalog.list({
      projectName: 'registered-repo',
      ungroupedOnly: true,
      includePinned: false,
      limit: 10,
    })
    expect(regCustomPage.ok && regCustomPage.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['reg-direct-1'])

    // Project-mode filter (`projectName` without `ungroupedOnly`) returns all unpinned sessions of that project!
    const regAllPage = await catalog.list({
      projectName: 'registered-repo',
      includePinned: false,
      limit: 10,
    })
    expect(regAllPage.ok && regAllPage.value.sessions.map(s => s.ref.remoteSessionId)).toEqual([
      'game-1',
      'game-2',
      'reg-direct-1',
    ])

    // Ungrouped (`最近`) filter returns only ungrouped non-project sessions!
    const recentPage = await catalog.list({ ungroupedOnly: true, includePinned: false, limit: 10 })
    expect(recentPage.ok && recentPage.value.sessions.map(s => s.ref.remoteSessionId)).toEqual([
      'recent-1',
      'recent-2',
      'recent-3',
    ])

    // Validate new list filter fields through parseServiceTaskRequest + executeServiceTaskRequest!
    const parsedReq = parseServiceTaskRequest('list', {
      projectName: 'older-derived-repo',
      ungroupedOnly: true,
      includePinned: false,
      limit: 20,
    })
    const rpcRes = await executeServiceTaskRequest({
      request: parsedReq,
      scope: { providers: ['openai'] },
      platform: {
        listTasks: q => catalog.list(q),
        listModels: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'n/a' } }),
        readTask: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'n/a' } }),
        createTask: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'n/a' } }),
        controlTask: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'n/a' } }),
        submitTurn: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'n/a' } }),
        controlTurn: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'n/a' } }),
      },
      current: () => true,
      markEffect: () => {},
    })
    expect(rpcRes).toMatchObject({
      ok: true,
      value: {
        sessions: [expect.objectContaining({ ref: { providerId: 'openai', remoteSessionId: 'derived-1' } })],
      },
    })

    // Persisted disk cache hydration also preserves complete derived projects on cold restart!
    await catalog.flush()
    const warmCatalog = new LocalMultiRuntimeHistoryCatalog({
      cacheDirectory: cacheDir,
      codexHome,
      aidenHome,
      prewarm: false,
    })
    const warmPage1 = await warmCatalog.list({ limit: 2, includePinned: true })
    expect(warmPage1.ok).toBe(true)
    if (warmPage1.ok) {
      expect(warmPage1.value.nativeProjects).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'older-derived-repo', sessionCount: 1 }),
          expect.objectContaining({ name: 'aiden-only-repo', sessionCount: 1 }),
        ]),
      )
    }
    catalog.close()
    warmCatalog.close()
  })
})
