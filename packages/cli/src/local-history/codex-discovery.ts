import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { CordisXNativeGroupSummary, CordisXNativeProjectSummary } from '../platform-contracts.js'
import { readHeadJsonLines } from './jsonl-tail-scanner.js'
import {
  applySessionLiveStatus,
  type CachedTailProbeEntry,
  hasExpiredActiveTurn,
  probeCodexRolloutTailStatus,
  selectCodexHotSetCandidates,
  stripSessionLiveStatus,
  UNCONNECTED_ACTIVE_MTIME_WINDOW_MS,
} from './unconnected-status-probe.js'
import {
  buildSearchBlob,
  cleanSingleLinePreview,
  type LocalIndexedSession,
  type RuntimeDiscoveryBatch,
  workspaceBasename,
} from './types.js'

const VALID_PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const ROLLOUT_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/iu
const SCRATCH_CODEX_CWD_RE = /\/Documents\/Codex\/\d{4}-\d{2}-\d{2}(?:\/|$)/u
const WORKTREE_REPO_RE = /\/(?:\.codex|\.gemini\/antigravity)\/worktrees\/[^/]+\/([^/]+)/u

interface CodexGlobalStateParsed {
  readonly pinnedThreadOrder: ReadonlyMap<string, number>
  readonly pinnedProjectKeys: ReadonlySet<string>
  readonly threadTitles: ReadonlyMap<string, string>
  readonly threadProjectAssignments: ReadonlyMap<string, string>
  readonly projectlessThreadIds: ReadonlySet<string>
  readonly legacyProjects: ReadonlyMap<
    string,
    { readonly id: string; readonly name: string; readonly rootPaths: readonly string[] }
  >
  readonly legacyToAppServerProjectId: ReadonlyMap<string, string>
}

interface ResolvedProjectEntry {
  readonly id: string
  readonly name: string
  readonly rootPaths: string[]
  pinned: boolean
  position: number
}

function emptyGlobalState(): CodexGlobalStateParsed {
  return {
    pinnedThreadOrder: new Map(),
    pinnedProjectKeys: new Set(),
    threadTitles: new Map(),
    threadProjectAssignments: new Map(),
    projectlessThreadIds: new Set(),
    legacyProjects: new Map(),
    legacyToAppServerProjectId: new Map(),
  }
}

function asObj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function normalizePosixRoot(p: string): string {
  const trimmed = p.trim().replace(/\/+$/u, '')
  return trimmed || '/'
}

function toIsoFromMsOrSec(msVal: unknown, secVal: unknown): { readonly iso?: string; readonly ms: number } {
  if (typeof msVal === 'number' && Number.isFinite(msVal) && msVal > 0) {
    const ms = msVal > 1e11 ? msVal : msVal * 1000
    return { iso: new Date(ms).toISOString(), ms }
  }
  if (typeof secVal === 'number' && Number.isFinite(secVal) && secVal > 0) {
    const ms = secVal > 1e11 ? secVal : secVal * 1000
    return { iso: new Date(ms).toISOString(), ms }
  }
  return { ms: 0 }
}

function parseGlobalStateJson(raw: unknown): CodexGlobalStateParsed {
  const root = asObj(raw)
  if (!root) return emptyGlobalState()

  const pinnedThreadOrder = new Map<string, number>()
  if (Array.isArray(root['pinned-thread-ids'])) {
    root['pinned-thread-ids'].forEach((id, idx) => {
      if (typeof id === 'string' && id.trim() && !pinnedThreadOrder.has(id.trim())) {
        pinnedThreadOrder.set(id.trim(), idx)
      }
    })
  }

  const pinnedProjectKeys = new Set<string>()
  if (Array.isArray(root['pinned-project-ids'])) {
    for (const item of root['pinned-project-ids']) {
      if (typeof item === 'string' && item.trim()) pinnedProjectKeys.add(normalizePosixRoot(item))
    }
  }

  const threadTitles = new Map<string, string>()
  const titlesMap = asObj(asObj(root['thread-titles'])?.titles)
  if (titlesMap) {
    for (const [tid, title] of Object.entries(titlesMap)) {
      if (typeof title === 'string' && title.trim()) threadTitles.set(tid, title.trim())
    }
  }

  const threadProjectAssignments = new Map<string, string>()
  const assignments = asObj(root['thread-project-assignments'])
  if (assignments) {
    for (const [tid, entry] of Object.entries(assignments)) {
      const pid = asObj(entry)?.projectId
      if (typeof pid === 'string' && pid.trim()) threadProjectAssignments.set(tid, pid.trim())
    }
  }

  const projectlessThreadIds = new Set<string>()
  if (Array.isArray(root['projectless-thread-ids'])) {
    for (const id of root['projectless-thread-ids']) {
      if (typeof id === 'string' && id.trim()) projectlessThreadIds.add(id.trim())
    }
  }

  const legacyProjects = new Map<
    string,
    { readonly id: string; readonly name: string; readonly rootPaths: readonly string[] }
  >()
  const localProjects = asObj(root['local-projects'])
  if (localProjects) {
    for (const [pid, value] of Object.entries(localProjects)) {
      const obj = asObj(value)
      const name = typeof obj?.name === 'string' ? obj.name.trim() : ''
      if (!name) continue
      const rootPaths = Array.isArray(obj?.rootPaths)
        ? obj.rootPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map(normalizePosixRoot)
        : []
      legacyProjects.set(pid, { id: pid, name, rootPaths })
    }
  }

  const legacyToAppServerProjectId = new Map<string, string>()
  const migrationByHost = asObj(root['app-server-project-id-by-legacy-project-id-by-host'])
  if (migrationByHost) {
    for (const hostMapping of Object.values(migrationByHost)) {
      const mapObj = asObj(hostMapping)
      if (!mapObj) continue
      for (const [legacyId, appServerId] of Object.entries(mapObj)) {
        if (typeof appServerId === 'string' && appServerId.trim()) {
          legacyToAppServerProjectId.set(legacyId, appServerId.trim())
        }
      }
    }
  }

  return {
    pinnedThreadOrder,
    pinnedProjectKeys,
    threadTitles,
    threadProjectAssignments,
    projectlessThreadIds,
    legacyProjects,
    legacyToAppServerProjectId,
  }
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

async function statSignature(filePath: string): Promise<string> {
  try {
    const s = await stat(filePath)
    return `${s.size}:${Math.floor(s.mtimeMs)}`
  } catch {
    return '0:0'
  }
}

export function resolveExistingCodexRolloutPath(candidatePath: string | undefined): string | undefined {
  if (!candidatePath) return undefined
  if (existsSync(candidatePath)) return candidatePath
  if (candidatePath.toLowerCase().endsWith('.jsonl')) {
    const zstPath = `${candidatePath}.zst`
    if (existsSync(zstPath)) return zstPath
  }
  return undefined
}

async function walkRolloutFiles(dir: string, maxDepth = 4): Promise<string[]> {
  if (maxDepth < 0) return []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const plainBasenames = new Set<string>()
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
      plainBasenames.add(entry.name.toLowerCase())
    }
  }
  const results: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...await walkRolloutFiles(full, maxDepth - 1))
    } else if (entry.isFile()) {
      const lower = entry.name.toLowerCase()
      if (lower.endsWith('.jsonl')) {
        results.push(full)
      } else if (lower.endsWith('.jsonl.zst') && !plainBasenames.has(lower.slice(0, -'.zst'.length))) {
        results.push(full)
      }
    }
  }
  return results
}

export class CodexLocalDiscovery {
  private lastFingerprint = ''
  private lastHotSetSig = ''
  private cachedBatch: RuntimeDiscoveryBatch = { sessions: [], groups: [], projects: [] }
  private globalStateSig = ''
  private globalState: CodexGlobalStateParsed = emptyGlobalState()
  private readonly statusProbeCache = new Map<string, CachedTailProbeEntry>()
  private readonly now: () => number
  private readonly fallbackFileCache = new Map<
    string,
    { readonly sig: string; readonly session: LocalIndexedSession }
  >()

  constructor(
    private readonly codexHome: string,
    options?: { readonly now?: () => number },
  ) {
    this.now = options?.now ?? Date.now
  }

  private async hotRolloutSignature(): Promise<string> {
    if (this.cachedBatch.sessions.length === 0) return ''
    const hot = selectCodexHotSetCandidates(this.cachedBatch.sessions, this.now())
    if (hot.length === 0) return ''
    const sigs = await Promise.all(
      hot.map(async s => `${s.remoteSessionId}:${await statSignature(s.transcriptPath!)}`),
    )
    return sigs.join(',')
  }

  async fingerprint(): Promise<string> {
    const sqlitePath = await findLatestCodexStateSqlite(this.codexHome)
    const [dbSig, walSig, gsSig, sessionsSig, hotSig] = await Promise.all([
      sqlitePath ? statSignature(sqlitePath) : Promise.resolve('none'),
      sqlitePath ? statSignature(`${sqlitePath}-wal`) : Promise.resolve('none'),
      statSignature(path.join(this.codexHome, '.codex-global-state.json')),
      statSignature(path.join(this.codexHome, 'sessions')),
      this.hotRolloutSignature(),
    ])
    return `codex|${sqlitePath ?? 'none'}|${dbSig}|${walSig}|${gsSig}|${sessionsSig}|${hotSig}`
  }

  private async baseFingerprint(): Promise<string> {
    const sqlitePath = await findLatestCodexStateSqlite(this.codexHome)
    const [dbSig, walSig, gsSig, sessionsSig] = await Promise.all([
      sqlitePath ? statSignature(sqlitePath) : Promise.resolve('none'),
      sqlitePath ? statSignature(`${sqlitePath}-wal`) : Promise.resolve('none'),
      statSignature(path.join(this.codexHome, '.codex-global-state.json')),
      statSignature(path.join(this.codexHome, 'sessions')),
    ])
    return `codex|${sqlitePath ?? 'none'}|${dbSig}|${walSig}|${gsSig}|${sessionsSig}`
  }

  private async applyHotRolloutStatuses(
    sessions: readonly LocalIndexedSession[],
    nowMs: number,
  ): Promise<LocalIndexedSession[]> {
    const hot = selectCodexHotSetCandidates(sessions, nowMs)
    const hotPaths = new Map<string, LocalIndexedSession>()
    for (const candidate of hot) hotPaths.set(candidate.transcriptPath!, candidate)
    const probeResults = new Map<string, Awaited<ReturnType<typeof probeCodexRolloutTailStatus>>>()
    await Promise.all(
      [...hotPaths.entries()].map(async ([filePath]) => {
        const res = await probeCodexRolloutTailStatus(filePath, {
          nowMs,
          activeWindowMs: UNCONNECTED_ACTIVE_MTIME_WINDOW_MS,
          cache: this.statusProbeCache,
        })
        probeResults.set(filePath, res)
      }),
    )
    return sessions.map(session => {
      const pathKey = session.transcriptPath
      if (pathKey && probeResults.has(pathKey)) {
        return applySessionLiveStatus(session, probeResults.get(pathKey))
      }
      return stripSessionLiveStatus(session)
    })
  }

  async discover(): Promise<RuntimeDiscoveryBatch> {
    const nowMs = this.now()
    const fp = await this.baseFingerprint()
    const hotSig = await this.hotRolloutSignature()
    if (
      fp === this.lastFingerprint
      && hotSig === this.lastHotSetSig
      && !hasExpiredActiveTurn(this.cachedBatch.sessions, nowMs)
    ) {
      return this.cachedBatch
    }
    if (fp === this.lastFingerprint && this.cachedBatch.sessions.length > 0) {
      const refreshed = await this.applyHotRolloutStatuses(this.cachedBatch.sessions, nowMs)
      this.lastHotSetSig = await this.hotRolloutSignature()
      this.cachedBatch = { ...this.cachedBatch, sessions: refreshed }
      return this.cachedBatch
    }

    const gsPath = path.join(this.codexHome, '.codex-global-state.json')
    const gsSig = await statSignature(gsPath)
    if (gsSig !== this.globalStateSig) {
      this.globalStateSig = gsSig
      try {
        this.globalState = gsSig === '0:0'
          ? emptyGlobalState()
          : parseGlobalStateJson(JSON.parse(await readFile(gsPath, 'utf8')))
      } catch {
        this.globalState = emptyGlobalState()
      }
    }

    const gs = this.globalState
    const projectsById = new Map<string, ResolvedProjectEntry>()
    const projectByNameLower = new Map<string, ResolvedProjectEntry>()
    const groups: CordisXNativeGroupSummary[] = []
    const sectionsById = new Map<
      string,
      { readonly id: string; readonly name: string; readonly isPinnedSection: boolean }
    >()
    let hasSqlitePinnedSection = false
    const sessions: LocalIndexedSession[] = []
    const indexedIds = new Set<string>()

    const registerProject = (id: string, name: string, rootPaths: readonly string[], position: number) => {
      const cleanName = name.trim()
      if (!cleanName) return
      // Deduplicate same-name projects by merging rootPaths so duplicate worktree registrations collapse cleanly.
      const existingByName = projectByNameLower.get(cleanName.toLocaleLowerCase())
      if (existingByName) {
        projectsById.set(id, existingByName)
        for (const rp of rootPaths) {
          const norm = normalizePosixRoot(rp)
          if (!existingByName.rootPaths.includes(norm)) existingByName.rootPaths.push(norm)
          if (gs.pinnedProjectKeys.has(norm)) existingByName.pinned = true
        }
        if (gs.pinnedProjectKeys.has(id)) existingByName.pinned = true
        return
      }
      const normalizedRoots = [...new Set(rootPaths.map(normalizePosixRoot))]
      const pinned = gs.pinnedProjectKeys.has(id) || normalizedRoots.some(r => gs.pinnedProjectKeys.has(r))
      const entry: ResolvedProjectEntry = {
        id,
        name: cleanName,
        rootPaths: normalizedRoots,
        pinned,
        position,
      }
      projectsById.set(id, entry)
      projectByNameLower.set(cleanName.toLocaleLowerCase(), entry)
    }

    const sqlitePath = await findLatestCodexStateSqlite(this.codexHome)
    if (sqlitePath && existsSync(sqlitePath)) {
      let db: DatabaseSync | undefined
      try {
        db = new DatabaseSync(sqlitePath, { readOnly: true })
        const tables = new Set(
          (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name?: string }[])
            .map(r => r.name ?? ''),
        )

        if (tables.has('thread_sections')) {
          const rawSections = db.prepare('SELECT id, name FROM thread_sections').all() as {
            id?: unknown
            name?: unknown
          }[]
          rawSections.forEach((sec, idx) => {
            const id = typeof sec.id === 'string' ? sec.id.trim() : ''
            const name = typeof sec.name === 'string' ? sec.name.trim() : ''
            if (!id || !name) return
            const isPinnedSection = name.toLowerCase() === 'pinned'
            if (isPinnedSection) hasSqlitePinnedSection = true
            sectionsById.set(id, { id, name, isPinnedSection })
            if (!isPinnedSection) {
              groups.push({ id: `codex-section:${id}`, name, runtime: 'codex', position: idx })
            }
          })
        }

        if (tables.has('projects')) {
          const rootsByProject = new Map<string, string[]>()
          if (tables.has('project_roots')) {
            const rootRows = db.prepare('SELECT project_id, path FROM project_roots ORDER BY project_id, position')
              .all() as {
                project_id?: unknown
                path?: unknown
              }[]
            for (const r of rootRows) {
              if (typeof r.project_id === 'string' && typeof r.path === 'string' && r.path.trim()) {
                const list = rootsByProject.get(r.project_id) ?? []
                list.push(r.path)
                rootsByProject.set(r.project_id, list)
              }
            }
          }
          const projRows = db.prepare('SELECT id, name, position FROM projects ORDER BY position').all() as {
            id?: unknown
            name?: unknown
            position?: unknown
          }[]
          projRows.forEach((p, idx) => {
            if (typeof p.id === 'string' && typeof p.name === 'string') {
              registerProject(
                p.id,
                p.name,
                rootsByProject.get(p.id) ?? [],
                typeof p.position === 'number' ? p.position : idx,
              )
            }
          })
        }

        for (const [legacyId, legacyProj] of gs.legacyProjects) {
          const mappedId = gs.legacyToAppServerProjectId.get(legacyId)
          if (mappedId && projectsById.has(mappedId)) {
            const target = projectsById.get(mappedId)!
            projectsById.set(legacyId, target)
            for (const rp of legacyProj.rootPaths) {
              const norm = normalizePosixRoot(rp)
              if (!target.rootPaths.includes(norm)) target.rootPaths.push(norm)
              if (gs.pinnedProjectKeys.has(norm)) target.pinned = true
            }
          } else {
            registerProject(legacyId, legacyProj.name, legacyProj.rootPaths, projectsById.size + 100)
          }
        }

        if (tables.has('threads')) {
          const cols = new Set(
            (db.prepare('PRAGMA table_info(threads)').all() as { name?: string }[]).map(c => c.name ?? ''),
          )
          const selectCols = [
            'id',
            'rollout_path',
            'created_at',
            'updated_at',
            'model_provider',
            'cwd',
            'title',
            'archived',
            ...[
              'created_at_ms',
              'updated_at_ms',
              'recency_at_ms',
              'first_user_message',
              'preview',
              'model',
              'reasoning_effort',
              'name',
              'is_pinned',
              'thread_section_id',
              'section_position',
              'project_id',
              'attached_thread_parent_id',
            ].filter(c => cols.has(c)),
          ]
          const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM threads`).all() as Record<string, unknown>[]

          const resolveProjectForThread = (
            threadId: string,
            explicitProjectId: string | undefined,
            cwd: string,
          ): { readonly projectId?: string; readonly projectName?: string } => {
            if (explicitProjectId && projectsById.has(explicitProjectId)) {
              const p = projectsById.get(explicitProjectId)!
              return { projectId: p.id, projectName: p.name }
            }
            const assigned = gs.threadProjectAssignments.get(threadId)
            if (assigned && projectsById.has(assigned)) {
              const p = projectsById.get(assigned)!
              return { projectId: p.id, projectName: p.name }
            }
            const normCwd = normalizePosixRoot(cwd)
            let bestMatch: { proj: ResolvedProjectEntry; rootLen: number } | undefined
            for (const proj of new Set(projectsById.values())) {
              for (const root of proj.rootPaths) {
                if (normCwd === root || normCwd.startsWith(`${root}/`)) {
                  if (!bestMatch || root.length > bestMatch.rootLen) {
                    bestMatch = { proj, rootLen: root.length }
                  }
                }
              }
            }
            if (bestMatch) {
              return { projectId: bestMatch.proj.id, projectName: bestMatch.proj.name }
            }
            const wtMatch = WORKTREE_REPO_RE.exec(normCwd)
            if (wtMatch) {
              const byName = projectByNameLower.get(wtMatch[1]!.toLocaleLowerCase())
              if (byName) return { projectId: byName.id, projectName: byName.name }
            }
            if (
              gs.projectlessThreadIds.has(threadId)
              || SCRATCH_CODEX_CWD_RE.test(normCwd)
              || normCwd === '/'
              || normCwd.startsWith('/tmp/')
              || normCwd.startsWith('/private/tmp/')
              || normCwd === path.dirname(this.codexHome)
            ) {
              return {}
            }
            const base = workspaceBasename(normCwd)
            if (!base) return {}
            const existingNamed = projectByNameLower.get(base.toLocaleLowerCase())
            if (existingNamed) return { projectId: existingNamed.id, projectName: existingNamed.name }
            return { projectId: `cwd:${normCwd}`, projectName: base }
          }

          for (const row of rows) {
            const id = typeof row.id === 'string' ? row.id.trim() : ''
            if (!id) continue
            indexedIds.add(id)
            const rawProvider = typeof row.model_provider === 'string' && row.model_provider.trim()
              ? row.model_provider.trim()
              : 'openai'
            const providerId = VALID_PROVIDER_ID.test(rawProvider) ? rawProvider : 'openai'
            const cwd = typeof row.cwd === 'string' && row.cwd.startsWith('/') ? row.cwd : '/'
            const customName = typeof row.name === 'string' && row.name.trim()
              ? row.name.trim()
              : gs.threadTitles.get(id)
            const rawTitle = typeof row.title === 'string' ? row.title.trim() : ''
            const preview = cleanSingleLinePreview(
              (typeof row.preview === 'string' && row.preview.trim())
                || (typeof row.first_user_message === 'string' ? row.first_user_message : undefined)
                || rawTitle,
            )
            const title = customName || cleanSingleLinePreview(rawTitle, 120) || preview
            const archived = row.archived === 1 || row.archived === true
            const sectionId = typeof row.thread_section_id === 'string' ? row.thread_section_id : undefined
            const section = sectionId ? sectionsById.get(sectionId) : undefined
            const sectionPos = typeof row.section_position === 'number' && Number.isFinite(row.section_position)
              ? row.section_position
              : undefined
            const gsPinOrder = hasSqlitePinnedSection ? undefined : gs.pinnedThreadOrder.get(id)
            const pinned = !archived
              && (row.is_pinned === 1 || section?.isPinnedSection === true || gsPinOrder !== undefined)
            const pinnedOrder = !pinned
              ? undefined
              : section?.isPinnedSection && sectionPos !== undefined
              ? sectionPos
              : gsPinOrder
            const groupId = section && !section.isPinnedSection ? `codex-section:${section.id}` : undefined
            const groupName = section && !section.isPinnedSection ? section.name : undefined
            const groupOrder = groupId ? sectionPos : undefined

            const { projectId, projectName } = resolveProjectForThread(
              id,
              typeof row.project_id === 'string' ? row.project_id : undefined,
              cwd,
            )

            const created = toIsoFromMsOrSec(row.created_at_ms, row.created_at)
            const updated = toIsoFromMsOrSec(row.recency_at_ms ?? row.updated_at_ms, row.updated_at)
            const modelId = typeof row.model === 'string' && row.model.trim() ? row.model.trim() : 'gpt-5'
            const effort =
              typeof row.reasoning_effort === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(row.reasoning_effort)
                ? row.reasoning_effort
                : undefined
            const rolloutPath = typeof row.rollout_path === 'string' && row.rollout_path.trim()
              ? row.rollout_path.trim()
              : undefined
            const parentId = typeof row.attached_thread_parent_id === 'string' && row.attached_thread_parent_id.trim()
              ? row.attached_thread_parent_id.trim()
              : undefined

            sessions.push({
              runtime: 'codex',
              runtimeLabel: 'Codex',
              providerId,
              remoteSessionId: id,
              hostId: `codex-local:${providerId}`,
              modelId,
              cwd,
              ...(title ? { title } : {}),
              ...(preview ? { preview } : {}),
              state: archived ? 'archived' : 'active',
              pinned,
              ...(pinnedOrder !== undefined ? { pinnedOrder } : {}),
              archived,
              ...(projectId ? { projectId } : {}),
              ...(projectName ? { projectName } : {}),
              ...(groupId ? { groupId } : {}),
              ...(groupName ? { groupName } : {}),
              ...(groupOrder !== undefined ? { groupOrder } : {}),
              ...(effort ? { reasoningEffort: effort } : {}),
              ...(created.iso ? { createdAt: created.iso } : {}),
              ...(updated.iso ? { updatedAt: updated.iso } : {}),
              sortTimestampMs: updated.ms || created.ms,
              ...(rolloutPath ? { transcriptPath: rolloutPath, transcriptFormat: 'codex-rollout' as const } : {}),
              topLevel: parentId === undefined,
              searchBlob: buildSearchBlob([
                id,
                providerId,
                modelId,
                'codex',
                title,
                rawTitle,
                preview,
                cwd,
                projectName,
                groupName,
              ]),
            })
          }
        }
      } catch {
        // Fall through to sessions/ directory discovery if SQLite cannot be queried.
      } finally {
        db?.close()
      }
    } else {
      for (const [legacyId, legacyProj] of gs.legacyProjects) {
        registerProject(legacyId, legacyProj.name, legacyProj.rootPaths, projectsById.size)
      }
    }

    // Fallback scan of `sessions/**/*.jsonl` when SQLite is absent or for brand-new unindexed rollouts.
    const sessionsDir = path.join(this.codexHome, 'sessions')
    if (!sqlitePath || sessions.length === 0) {
      const files = await walkRolloutFiles(sessionsDir)
      for (const file of files) {
        const m = ROLLOUT_UUID_RE.exec(file)
        const fileId = m?.[1]
        if (fileId && indexedIds.has(fileId)) continue
        const sig = await statSignature(file)
        const cached = this.fallbackFileCache.get(file)
        if (cached && cached.sig === sig) {
          sessions.push(cached.session)
          indexedIds.add(cached.session.remoteSessionId)
          continue
        }
        try {
          const head = await readHeadJsonLines(file, { maxLines: 20, maxBytes: 128 * 1024 })
          let sessionId = fileId
          let cwd = '/'
          let providerId = 'openai'
          let modelId = 'gpt-5'
          let firstPrompt: string | undefined
          let createdIso: string | undefined
          for (const { record } of head.records) {
            if (!createdIso && typeof record.timestamp === 'string') createdIso = record.timestamp
            const pl = asObj(record.payload)
            if (record.type === 'session_meta' && pl) {
              if (!sessionId && typeof pl.session_id === 'string') sessionId = pl.session_id
              if (typeof pl.cwd === 'string' && pl.cwd.startsWith('/')) cwd = pl.cwd
              if (typeof pl.model_provider === 'string' && VALID_PROVIDER_ID.test(pl.model_provider)) {
                providerId = pl.model_provider
              }
            } else if (record.type === 'event_msg' && pl?.type === 'thread_settings_applied') {
              const mdl = asObj(pl.thread_settings)?.model
              if (typeof mdl === 'string' && mdl.trim()) modelId = mdl.trim()
            } else if (!firstPrompt && record.type === 'event_msg' && pl?.type === 'item_completed') {
              const item = asObj(pl.item)
              if (item?.type === 'UserMessage' && Array.isArray(item.content)) {
                const txt = item.content
                  .map(c => asObj(c)?.text)
                  .filter((t): t is string => typeof t === 'string')
                  .join('\n')
                firstPrompt = cleanSingleLinePreview(txt)
              }
            }
          }
          if (!sessionId || indexedIds.has(sessionId)) continue
          const fileStat = await stat(file)
          const updatedIso = new Date(fileStat.mtimeMs).toISOString()
          const customTitle = gs.threadTitles.get(sessionId)
          const title = customTitle || firstPrompt || sessionId.slice(0, 8)
          const pinOrder = hasSqlitePinnedSection ? undefined : gs.pinnedThreadOrder.get(sessionId)
          const pinned = pinOrder !== undefined
          const base = cwd !== '/' ? workspaceBasename(cwd) : undefined
          const built: LocalIndexedSession = {
            runtime: 'codex',
            runtimeLabel: 'Codex',
            providerId,
            remoteSessionId: sessionId,
            hostId: `codex-local:${providerId}`,
            modelId,
            cwd,
            title,
            ...(firstPrompt ? { preview: firstPrompt } : {}),
            state: 'active',
            pinned,
            ...(pinOrder !== undefined ? { pinnedOrder: pinOrder } : {}),
            archived: false,
            ...(base ? { projectId: `cwd:${normalizePosixRoot(cwd)}`, projectName: base } : {}),
            ...(createdIso ? { createdAt: createdIso } : {}),
            updatedAt: updatedIso,
            sortTimestampMs: fileStat.mtimeMs,
            transcriptPath: file,
            transcriptFormat: 'codex-rollout',
            topLevel: true,
            searchBlob: buildSearchBlob([sessionId, providerId, modelId, 'codex', title, firstPrompt, cwd, base]),
          }
          this.fallbackFileCache.set(file, { sig, session: built })
          sessions.push(built)
          indexedIds.add(sessionId)
        } catch {
          // Unreadable candidate rollout file.
        }
      }
    }

    const uniqueProjects: CordisXNativeProjectSummary[] = [...new Set(projectsById.values())]
      .sort((a, b) => a.position - b.position)
      .map(p => ({
        id: p.id,
        name: p.name,
        ...(p.rootPaths[0] ? { rootPath: p.rootPaths[0] } : {}),
        ...(p.pinned ? { pinned: true } : {}),
        position: p.position,
      }))

    const probedSessions = await this.applyHotRolloutStatuses(sessions, nowMs)
    this.lastFingerprint = fp
    this.cachedBatch = { sessions: probedSessions, groups, projects: uniqueProjects }
    this.lastHotSetSig = await this.hotRolloutSignature()
    return this.cachedBatch
  }

  async findRolloutFileById(sessionId: string): Promise<string | undefined> {
    if (!/^[A-Za-z0-9._-]{4,128}$/u.test(sessionId)) return undefined
    let zstFallback: string | undefined
    for (const root of [path.join(this.codexHome, 'sessions'), path.join(this.codexHome, 'archived_sessions')]) {
      const files = await walkRolloutFiles(root)
      for (const file of files) {
        if (!path.basename(file).includes(sessionId)) continue
        if (!file.toLowerCase().endsWith('.zst')) return file
        if (!zstFallback) zstFallback = file
      }
    }
    return zstFallback
  }
}
