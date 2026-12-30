import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { CordisXNativeGroupSummary, CordisXNativeProjectSummary } from '../platform-contracts.js'
import { readHeadJsonLines, scanJsonLinesBackward } from './jsonl-tail-scanner.js'
import { cleanAntigravityUserContent } from './transcript-parsers.js'
import {
  applySessionLiveStatus,
  type CachedTailProbeEntry,
  hasExpiredActiveTurn,
  mapAntigravityDbStatus,
  probeAidenSessionStatus,
  probeClaudeJsonlTailStatus,
  UNCONNECTED_ACTIVE_MTIME_WINDOW_MS,
} from './unconnected-status-probe.js'
import {
  buildSearchBlob,
  cleanSingleLinePreview,
  type LocalIndexedSession,
  type RuntimeDiscoveryBatch,
  workspaceBasename,
} from './types.js'

export const AGY_LOCAL_PROVIDER_ID = 'agy-local'
export const CLAUDE_LOCAL_PROVIDER_ID = 'claude-code-local'
export const AIDEN_LOCAL_PROVIDER_ID = 'acp-aiden'

interface AgyAnnotation {
  readonly title?: string
  readonly pinned?: boolean
  readonly starred?: boolean
  readonly archived?: boolean
  readonly groupId?: string
}

function unescapePbtxtString(escaped: string): string {
  const bytes: number[] = []
  let i = 0
  while (i < escaped.length) {
    const ch = escaped[i]!
    if (ch !== '\\' || i + 1 >= escaped.length) {
      const encoded = Buffer.from(ch, 'utf8')
      for (const b of encoded) bytes.push(b)
      i += 1
      continue
    }
    const next = escaped[i + 1]!
    if (next >= '0' && next <= '7') {
      let oct = next
      let step = 2
      while (step <= 3 && i + step < escaped.length && escaped[i + step]! >= '0' && escaped[i + step]! <= '7') {
        oct += escaped[i + step]!
        step += 1
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff)
      i += step
    } else if (next === 'x' && i + 3 < escaped.length && /^[0-9a-fA-F]{2}$/u.test(escaped.slice(i + 2, i + 4))) {
      bytes.push(Number.parseInt(escaped.slice(i + 2, i + 4), 16))
      i += 4
    } else if (next === 'n') {
      bytes.push(0x0a)
      i += 2
    } else if (next === 'r') {
      bytes.push(0x0d)
      i += 2
    } else if (next === 't') {
      bytes.push(0x09)
      i += 2
    } else {
      const encoded = Buffer.from(next, 'utf8')
      for (const b of encoded) bytes.push(b)
      i += 2
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

export function parseAgyAnnotationPbtxt(content: string): AgyAnnotation {
  const titleMatch = /(?:^|\s)title:\s*"((?:[^"\\]|\\.)*)"/u.exec(content)
  const groupMatch = /(?:^|\s)conversation_group_id:\s*"((?:[^"\\]|\\.)*)"/u.exec(content)
  const pinnedMatch = /(?:^|\s)pinned:\s*(true|false)\b/u.exec(content)
  const starredMatch = /(?:^|\s)starred:\s*(true|false)\b/u.exec(content)
  const archivedMatch = /(?:^|\s)archived:\s*(true|false)\b/u.exec(content)
  const title = titleMatch ? unescapePbtxtString(titleMatch[1]!).trim() : undefined
  const groupId = groupMatch ? unescapePbtxtString(groupMatch[1]!).trim() : undefined
  return {
    ...(title ? { title } : {}),
    ...(groupId ? { groupId } : {}),
    ...(pinnedMatch ? { pinned: pinnedMatch[1] === 'true' } : {}),
    ...(starredMatch ? { starred: starredMatch[1] === 'true' } : {}),
    ...(archivedMatch ? { archived: archivedMatch[1] === 'true' } : {}),
  }
}

function parseWorkspaceUrisToCwd(rawUris: unknown, fallbackCwd: string): string {
  if (typeof rawUris === 'string' && rawUris.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(rawUris)
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === 'string' && entry.startsWith('file://')) {
            const resolved = fileURLToPath(entry)
            if (resolved.startsWith('/')) return resolved
          } else if (typeof entry === 'string' && entry.startsWith('/')) {
            return entry
          }
        }
      }
    } catch {
      // Ignore malformed URI JSON.
    }
  }
  return fallbackCwd
}

async function statSig(filePath: string): Promise<string> {
  try {
    const s = await stat(filePath)
    return `${s.size}:${Math.floor(s.mtimeMs)}`
  } catch {
    return '0:0'
  }
}

function parseDateSafe(raw: unknown): { readonly iso?: string; readonly ms: number } {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e15 ? Math.floor(raw / 1e6) : raw > 1e11 ? raw : raw * 1000
    return { iso: new Date(ms).toISOString(), ms }
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim())
    if (!Number.isNaN(parsed)) return { iso: new Date(parsed).toISOString(), ms: parsed }
  }
  return { ms: 0 }
}

export class ExternalRuntimesDiscovery {
  private agyFingerprint = ''
  private agyBatch: RuntimeDiscoveryBatch = { sessions: [], groups: [], projects: [] }
  private readonly agyAnnotCache = new Map<string, { readonly sig: string; readonly value: AgyAnnotation }>()
  private readonly agyFallbackCache = new Map<string, { readonly sig: string; readonly session: LocalIndexedSession }>()

  private claudeFingerprint = ''
  private claudeBatch: RuntimeDiscoveryBatch = { sessions: [], groups: [], projects: [] }
  private readonly claudeFileCache = new Map<string, { readonly sig: string; readonly session: LocalIndexedSession }>()

  private aidenFingerprint = ''
  private aidenBatch: RuntimeDiscoveryBatch = { sessions: [], groups: [], projects: [] }
  private readonly aidenDirCache = new Map<string, { readonly sig: string; readonly session: LocalIndexedSession }>()
  private readonly claudeStatusCache = new Map<string, CachedTailProbeEntry>()
  private readonly aidenStatusCache = new Map<string, CachedTailProbeEntry>()
  private readonly now: () => number

  constructor(
    private readonly roots: {
      readonly antigravityHome?: string
      readonly claudeHome?: string
      readonly aidenHome?: string
      readonly defaultCwd?: string
      readonly now?: () => number
    },
  ) {
    this.now = roots.now ?? Date.now
  }

  private get fallbackCwd(): string {
    const candidate = this.roots.defaultCwd
    return candidate && candidate.startsWith('/') ? candidate : '/'
  }

  async fingerprint(): Promise<string> {
    const agyHome = this.roots.antigravityHome
    const claudeProjects = this.roots.claudeHome ? path.join(this.roots.claudeHome, 'projects') : undefined
    const aidenHome = this.roots.aidenHome
    const [agyDb, agyWal, agyAnnot, agyBrain, claudeRoot, aidenLog, aidenTasks, claudeHotSig, aidenHotSig] =
      await Promise
        .all([
          agyHome ? statSig(path.join(agyHome, 'conversation_summaries.db')) : Promise.resolve('none'),
          agyHome ? statSig(path.join(agyHome, 'conversation_summaries.db-wal')) : Promise.resolve('none'),
          agyHome ? statSig(path.join(agyHome, 'annotations')) : Promise.resolve('none'),
          agyHome ? statSig(path.join(agyHome, 'brain')) : Promise.resolve('none'),
          claudeProjects ? statSig(claudeProjects) : Promise.resolve('none'),
          aidenHome ? statSig(path.join(aidenHome, 'log')) : Promise.resolve('none'),
          aidenHome ? statSig(path.join(aidenHome, 'tasks')) : Promise.resolve('none'),
          this.hotClaudeFilesSig(),
          this.hotAidenDirsSig(),
        ])
    return `ext|${agyDb}|${agyWal}|${agyAnnot}|${agyBrain}|${claudeRoot}|${aidenLog}|${aidenTasks}|${claudeHotSig}|${aidenHotSig}`
  }

  private async hotClaudeFilesSig(): Promise<string> {
    if (this.claudeBatch.sessions.length === 0) return ''
    const hot = [...this.claudeBatch.sessions]
      .sort((a, b) => b.sortTimestampMs - a.sortTimestampMs)
      .slice(0, 20)
      .map(s => s.transcriptPath)
      .filter((p): p is string => typeof p === 'string' && p.length > 0)
    if (hot.length === 0) return ''
    const sigs = await Promise.all(hot.map(p => statSig(p)))
    return sigs.join(',')
  }

  private async hotAidenDirsSig(): Promise<string> {
    const aidenHome = this.roots.aidenHome
    if (!aidenHome || this.aidenBatch.sessions.length === 0) return ''
    const hot = [...this.aidenBatch.sessions]
      .sort((a, b) => b.sortTimestampMs - a.sortTimestampMs)
      .slice(0, 20)
    const sigs = await Promise.all(
      hot.map(async s => {
        const taskDir = path.join(aidenHome, 'tasks', s.remoteSessionId)
        try {
          const names = (await readdir(taskDir)).filter(f => /^task-\d+\.json$/u.test(f)).sort().slice(-20)
          const fileSigs = await Promise.all(names.map(n => statSig(path.join(taskDir, n))))
          return `${s.remoteSessionId}:${fileSigs.join(';')}`
        } catch {
          return `${s.remoteSessionId}:none`
        }
      }),
    )
    return sigs.join(',')
  }

  async discoverAll(): Promise<RuntimeDiscoveryBatch> {
    const [agy, claude, aiden] = await Promise.all([
      this.discoverAntigravity(),
      this.discoverClaudeCode(),
      this.discoverAiden(),
    ])
    return {
      sessions: [...agy.sessions, ...claude.sessions, ...aiden.sessions],
      groups: [...agy.groups, ...claude.groups, ...aiden.groups],
      projects: [...agy.projects, ...claude.projects, ...aiden.projects],
    }
  }

  private async discoverAntigravity(): Promise<RuntimeDiscoveryBatch> {
    const home = this.roots.antigravityHome
    if (!home || !existsSync(home)) return { sessions: [], groups: [], projects: [] }

    const dbPath = path.join(home, 'conversation_summaries.db')
    const annotDir = path.join(home, 'annotations')
    const brainDir = path.join(home, 'brain')
    const [dbSig, walSig, annotSig, brainSig] = await Promise.all([
      statSig(dbPath),
      statSig(`${dbPath}-wal`),
      statSig(annotDir),
      statSig(brainDir),
    ])
    const nowMs = this.now()
    const fp = `agy|${dbSig}|${walSig}|${annotSig}|${brainSig}`
    if (fp === this.agyFingerprint && !hasExpiredActiveTurn(this.agyBatch.sessions, nowMs)) return this.agyBatch

    const annotations = new Map<string, AgyAnnotation>()
    try {
      const files = await readdir(annotDir)
      for (const file of files) {
        if (!file.endsWith('.pbtxt')) continue
        const id = file.slice(0, -'.pbtxt'.length)
        const full = path.join(annotDir, file)
        const sig = await statSig(full)
        const cached = this.agyAnnotCache.get(id)
        if (cached && cached.sig === sig) {
          annotations.set(id, cached.value)
          continue
        }
        try {
          const parsed = parseAgyAnnotationPbtxt(await readFile(full, 'utf8'))
          this.agyAnnotCache.set(id, { sig, value: parsed })
          annotations.set(id, parsed)
        } catch {
          // Ignore malformed annotation file.
        }
      }
    } catch {
      // No annotations directory.
    }

    const sessions: LocalIndexedSession[] = []
    const groupsMap = new Map<string, CordisXNativeGroupSummary>()
    const projectsMap = new Map<string, CordisXNativeProjectSummary>()
    const seenIds = new Set<string>()

    if (existsSync(dbPath)) {
      let db: DatabaseSync | undefined
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        const ftsMeta = new Map<string, { archived: boolean; title?: string; workspace?: string; project?: string }>()
        try {
          const ftsRows = db.prepare(
            'SELECT conversation_id, archived, title, workspace, project FROM conversations_fts WHERE chunk_index = -1',
          ).all() as Record<string, unknown>[]
          for (const r of ftsRows) {
            const cid = typeof r.conversation_id === 'string' ? r.conversation_id : ''
            if (!cid) continue
            ftsMeta.set(cid, {
              archived: r.archived === 1 || r.archived === true,
              ...(typeof r.title === 'string' && r.title.trim() ? { title: r.title.trim() } : {}),
              ...(typeof r.workspace === 'string' && r.workspace.trim() ? { workspace: r.workspace.trim() } : {}),
              ...(typeof r.project === 'string' && r.project.trim() ? { project: r.project.trim() } : {}),
            })
          }
        } catch {
          // FTS table optional.
        }

        const agyCols = new Set(
          (db.prepare('PRAGMA table_info(conversation_summaries)').all() as { name?: string }[]).map(c => c.name ?? ''),
        )
        const agySelectCols = [
          'conversation_id',
          'title',
          'preview',
          'last_modified_time',
          'workspace_uris',
          'project_id',
          'parent_conversation_id',
          'nesting_depth',
          'group_id',
          ...['status', 'not_fully_idle', 'killed'].filter(c => agyCols.has(c)),
        ]
        const rows = db.prepare(
          `SELECT ${agySelectCols.join(', ')} FROM conversation_summaries`,
        ).all() as Record<string, unknown>[]

        for (const r of rows) {
          const id = typeof r.conversation_id === 'string' ? r.conversation_id.trim() : ''
          if (!id) continue
          seenIds.add(id)
          const annot = annotations.get(id)
          const fts = ftsMeta.get(id)
          const cwd = parseWorkspaceUrisToCwd(r.workspace_uris, this.fallbackCwd)
          const rawPreview = cleanSingleLinePreview(typeof r.preview === 'string' ? r.preview : undefined)
          const dbTitle = typeof r.title === 'string' && r.title.trim() ? r.title.trim() : undefined
          const title = annot?.title || dbTitle || fts?.title || cleanSingleLinePreview(rawPreview, 100)
            || id.slice(0, 8)
          const archived = annot?.archived === true || fts?.archived === true
          const pinned = annot?.pinned === true || annot?.starred === true
          const rawGroupId = annot?.groupId
            || (typeof r.group_id === 'string' && r.group_id.trim() ? r.group_id.trim() : undefined)
          const groupId = rawGroupId ? `agy-group:${rawGroupId}` : undefined
          const groupName = rawGroupId
          if (groupId && groupName && !groupsMap.has(groupId)) {
            groupsMap.set(groupId, { id: groupId, name: groupName, runtime: 'agy' })
          }

          const rawProj =
            typeof r.project_id === 'string' && r.project_id.trim() && r.project_id !== 'default-cli-project'
              ? r.project_id.trim()
              : fts?.project
          const base = cwd !== this.fallbackCwd && cwd !== '/' ? workspaceBasename(cwd) : undefined
          const projectName = base || rawProj
          const projectId = projectName ? `agy-project:${projectName.toLocaleLowerCase()}` : undefined
          if (projectId && projectName && !projectsMap.has(projectId)) {
            projectsMap.set(projectId, {
              id: projectId,
              name: projectName,
              ...(cwd !== '/' && cwd !== this.fallbackCwd ? { rootPath: cwd } : {}),
            })
          }

          const parentId = typeof r.parent_conversation_id === 'string' ? r.parent_conversation_id.trim() : ''
          const depth = typeof r.nesting_depth === 'number' ? r.nesting_depth : 0
          const topLevel = parentId === '' && depth === 0
          const updated = parseDateSafe(r.last_modified_time)
          const transcriptPath = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')
          const hasStatusCols = agyCols.has('status') || agyCols.has('not_fully_idle') || agyCols.has('killed')
          const liveStatus = hasStatusCols
            ? mapAntigravityDbStatus(r.status, r.not_fully_idle, r.killed)
            : undefined

          sessions.push(applySessionLiveStatus({
            runtime: 'agy',
            runtimeLabel: 'Antigravity',
            providerId: AGY_LOCAL_PROVIDER_ID,
            remoteSessionId: id,
            hostId: AGY_LOCAL_PROVIDER_ID,
            modelId: 'gemini',
            cwd,
            title,
            ...(rawPreview ? { preview: rawPreview } : {}),
            state: archived ? 'archived' : 'active',
            pinned,
            archived,
            ...(projectId ? { projectId } : {}),
            ...(projectName ? { projectName } : {}),
            ...(groupId ? { groupId } : {}),
            ...(groupName ? { groupName } : {}),
            ...(updated.iso ? { updatedAt: updated.iso } : {}),
            sortTimestampMs: updated.ms,
            transcriptPath,
            transcriptFormat: 'agy-transcript',
            topLevel,
            searchBlob: buildSearchBlob([
              id,
              AGY_LOCAL_PROVIDER_ID,
              'agy',
              'antigravity',
              title,
              rawPreview,
              cwd,
              projectName,
              groupName,
            ]),
          }, liveStatus))
        }
      } catch {
        // Fall through to brain directory scan.
      } finally {
        db?.close()
      }
    }

    // Fallback scan of `brain/<id>/.system_generated/logs/transcript.jsonl` for unindexed conversations.
    try {
      const brainEntries = await readdir(brainDir, { withFileTypes: true })
      for (const entry of brainEntries) {
        if (!entry.isDirectory() || seenIds.has(entry.name)) continue
        const id = entry.name
        const transcriptPath = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')
        if (!existsSync(transcriptPath)) continue
        const annot = annotations.get(id)
        const sig = `${await statSig(transcriptPath)}|${JSON.stringify(annot ?? null)}`
        const cached = this.agyFallbackCache.get(id)
        if (cached && cached.sig === sig) {
          sessions.push(cached.session)
          continue
        }
        try {
          const head = await readHeadJsonLines(transcriptPath, { maxLines: 16, maxBytes: 128 * 1024 })
          let firstPrompt: string | undefined
          let modelId = 'gemini'
          for (const { record } of head.records) {
            if (typeof record.model === 'string' && record.model.trim()) modelId = record.model.trim()
            if (!firstPrompt && record.type === 'USER_INPUT' && typeof record.content === 'string') {
              firstPrompt = cleanSingleLinePreview(cleanAntigravityUserContent(record.content))
            }
          }
          const st = await stat(transcriptPath)
          const title = annot?.title || firstPrompt || id.slice(0, 8)
          const archived = annot?.archived === true
          const pinned = annot?.pinned === true || annot?.starred === true
          const built: LocalIndexedSession = {
            runtime: 'agy',
            runtimeLabel: 'Antigravity',
            providerId: AGY_LOCAL_PROVIDER_ID,
            remoteSessionId: id,
            hostId: AGY_LOCAL_PROVIDER_ID,
            modelId,
            cwd: this.fallbackCwd,
            title,
            ...(firstPrompt ? { preview: firstPrompt } : {}),
            state: archived ? 'archived' : 'active',
            pinned,
            archived,
            updatedAt: new Date(st.mtimeMs).toISOString(),
            sortTimestampMs: st.mtimeMs,
            transcriptPath,
            transcriptFormat: 'agy-transcript',
            topLevel: true,
            searchBlob: buildSearchBlob([id, AGY_LOCAL_PROVIDER_ID, 'agy', 'antigravity', title, firstPrompt]),
          }
          this.agyFallbackCache.set(id, { sig, session: built })
          sessions.push(built)
        } catch {
          // Ignore unreadable transcript.
        }
      }
    } catch {
      // No brain directory.
    }

    this.agyFingerprint = fp
    this.agyBatch = {
      sessions,
      groups: [...groupsMap.values()],
      projects: [...projectsMap.values()],
    }
    return this.agyBatch
  }

  private async discoverClaudeCode(): Promise<RuntimeDiscoveryBatch> {
    const home = this.roots.claudeHome
    const projectsRoot = home ? path.join(home, 'projects') : undefined
    if (!projectsRoot || !existsSync(projectsRoot)) return { sessions: [], groups: [], projects: [] }

    let projectDirs
    try {
      projectDirs = (await readdir(projectsRoot, { withFileTypes: true })).filter(d => d.isDirectory())
    } catch {
      return { sessions: [], groups: [], projects: [] }
    }

    const nowMs = this.now()
    const [dirSigs, hotClaudeSig] = await Promise.all([
      Promise.all(projectDirs.map(async d => `${d.name}:${await statSig(path.join(projectsRoot, d.name))}`)),
      this.hotClaudeFilesSig(),
    ])
    const fp = `claude|${dirSigs.join(',')}|${hotClaudeSig}`
    if (fp === this.claudeFingerprint && !hasExpiredActiveTurn(this.claudeBatch.sessions, nowMs)) {
      return this.claudeBatch
    }

    const sessions: LocalIndexedSession[] = []
    const projectsMap = new Map<string, CordisXNativeProjectSummary>()

    for (const dir of projectDirs) {
      const dirPath = path.join(projectsRoot, dir.name)
      let files
      try {
        files = (await readdir(dirPath)).filter(f => f.endsWith('.jsonl'))
      } catch {
        continue
      }
      for (const file of files) {
        const sessionId = file.slice(0, -'.jsonl'.length)
        const full = path.join(dirPath, file)
        const sig = await statSig(full)
        const cached = this.claudeFileCache.get(full)
        if (cached && cached.sig === sig) {
          const needsProbe = hasExpiredActiveTurn([cached.session], nowMs)
            || (cached.session.sortTimestampMs > 0
              && nowMs - cached.session.sortTimestampMs <= UNCONNECTED_ACTIVE_MTIME_WINDOW_MS)
          let refreshed = cached.session
          if (needsProbe) {
            const probed = await probeClaudeJsonlTailStatus(full, {
              nowMs,
              activeWindowMs: UNCONNECTED_ACTIVE_MTIME_WINDOW_MS,
              cache: this.claudeStatusCache,
            })
            const liveStatus = probed ?? (cached.session.activeTurn === true
              ? { runState: 'idle' as const, activeTurn: false, pendingApproval: false }
              : undefined)
            refreshed = applySessionLiveStatus(cached.session, liveStatus)
          }
          this.claudeFileCache.set(full, { sig, session: refreshed })
          sessions.push(refreshed)
          if (refreshed.projectId && refreshed.projectName && !projectsMap.has(refreshed.projectId)) {
            projectsMap.set(refreshed.projectId, {
              id: refreshed.projectId,
              name: refreshed.projectName,
              rootPath: refreshed.cwd,
            })
          }
          continue
        }
        try {
          const [head, st] = await Promise.all([
            readHeadJsonLines(full, { maxLines: 20, maxBytes: 128 * 1024 }),
            stat(full),
          ])
          let cwd = this.fallbackCwd
          let modelId = 'claude'
          let firstPrompt: string | undefined
          let customTitle: string | undefined
          let createdIso: string | undefined

          for (const { record } of head.records) {
            if (!createdIso && typeof record.timestamp === 'string') createdIso = record.timestamp
            if (cwd === this.fallbackCwd && typeof record.cwd === 'string' && record.cwd.startsWith('/')) {
              cwd = record.cwd
            }
            if (!customTitle && record.type === 'custom-title' && typeof record.customTitle === 'string') {
              customTitle = record.customTitle.trim()
            }
            if (!firstPrompt && record.type === 'user' && record.isSidechain !== true) {
              const msg = record.message as { content?: unknown } | undefined
              const raw = typeof msg?.content === 'string' ? msg.content : undefined
              if (raw) {
                firstPrompt = cleanSingleLinePreview(raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, ''))
              }
            }
            if (modelId === 'claude' && record.type === 'attachment') {
              const att = record.attachment as { type?: unknown; identity?: { modelId?: unknown } } | undefined
              if (att?.type === 'model' && typeof att.identity?.modelId === 'string') {
                modelId = att.identity.modelId
              }
            }
          }

          if (!customTitle) {
            await scanJsonLinesBackward(full, {
              maxScannedBytes: 64 * 1024,
              onRecord({ record }) {
                if (
                  record.type === 'custom-title' && typeof record.customTitle === 'string' && record.customTitle.trim()
                ) {
                  customTitle = record.customTitle.trim()
                  return 'stop'
                }
                return 'continue'
              },
            }).catch(() => undefined)
          }

          const title = customTitle || firstPrompt || sessionId.slice(0, 8)
          const base = cwd !== this.fallbackCwd && cwd !== '/' ? workspaceBasename(cwd) : undefined
          const projectId = base ? `cwd:${cwd.replace(/\/+$/u, '')}` : undefined
          if (projectId && base && !projectsMap.has(projectId)) {
            projectsMap.set(projectId, { id: projectId, name: base, rootPath: cwd })
          }

          const liveStatus = nowMs - st.mtimeMs <= UNCONNECTED_ACTIVE_MTIME_WINDOW_MS
            ? await probeClaudeJsonlTailStatus(full, {
              nowMs,
              activeWindowMs: UNCONNECTED_ACTIVE_MTIME_WINDOW_MS,
              cache: this.claudeStatusCache,
              fileStat: { size: st.size, mtimeMs: st.mtimeMs },
            })
            : undefined
          const built: LocalIndexedSession = applySessionLiveStatus({
            runtime: 'claude-code',
            runtimeLabel: 'Claude Code',
            providerId: CLAUDE_LOCAL_PROVIDER_ID,
            remoteSessionId: sessionId,
            hostId: CLAUDE_LOCAL_PROVIDER_ID,
            modelId,
            cwd,
            title,
            ...(firstPrompt ? { preview: firstPrompt } : {}),
            state: 'active',
            pinned: false,
            archived: false,
            ...(projectId ? { projectId } : {}),
            ...(base ? { projectName: base } : {}),
            ...(createdIso ? { createdAt: createdIso } : {}),
            updatedAt: new Date(st.mtimeMs).toISOString(),
            sortTimestampMs: st.mtimeMs,
            transcriptPath: full,
            transcriptFormat: 'claude-jsonl',
            topLevel: true,
            searchBlob: buildSearchBlob([
              sessionId,
              CLAUDE_LOCAL_PROVIDER_ID,
              'claude-code',
              'claude',
              modelId,
              title,
              firstPrompt,
              cwd,
              base,
            ]),
          }, liveStatus)
          this.claudeFileCache.set(full, { sig, session: built })
          sessions.push(built)
        } catch {
          // Ignore unreadable file.
        }
      }
    }

    this.claudeFingerprint = fp
    this.claudeBatch = { sessions, groups: [], projects: [...projectsMap.values()] }
    return this.claudeBatch
  }

  private async discoverAiden(): Promise<RuntimeDiscoveryBatch> {
    const home = this.roots.aidenHome
    if (!home || !existsSync(home)) return { sessions: [], groups: [], projects: [] }

    const logRoot = path.join(home, 'log')
    const tasksRoot = path.join(home, 'tasks')
    const nowMs = this.now()
    const [logSig, tasksSig, hotAidenSig] = await Promise.all([
      statSig(logRoot),
      statSig(tasksRoot),
      this.hotAidenDirsSig(),
    ])
    const fp = `aiden|${logSig}|${tasksSig}|${hotAidenSig}`
    if (fp === this.aidenFingerprint && !hasExpiredActiveTurn(this.aidenBatch.sessions, nowMs)) {
      return this.aidenBatch
    }

    const candidateDirs = new Map<string, string>()
    for (const root of [tasksRoot, logRoot]) {
      try {
        const entries = await readdir(root, { withFileTypes: true })
        for (const e of entries) {
          if (e.isDirectory() && /^[0-9a-f-]{16,64}$/iu.test(e.name)) {
            candidateDirs.set(e.name, path.join(root, e.name))
          }
        }
      } catch {
        // Optional directory.
      }
    }

    const sessions: LocalIndexedSession[] = []
    const projectsMap = new Map<string, CordisXNativeProjectSummary>()
    for (const [sessionId] of candidateDirs) {
      const logDir = path.join(logRoot, sessionId)
      const taskDir = path.join(tasksRoot, sessionId)
      const primaryDir = existsSync(path.join(logDir, 'prompts.json'))
        ? logDir
        : existsSync(taskDir)
        ? taskDir
        : logDir
      const probedStatus = existsSync(taskDir)
        ? await probeAidenSessionStatus(taskDir, {
          nowMs,
          activeWindowMs: UNCONNECTED_ACTIVE_MTIME_WINDOW_MS,
          cache: this.aidenStatusCache,
        })
        : undefined
      const cached = this.aidenDirCache.get(sessionId)
      const liveStatus = probedStatus ?? (cached?.session.activeTurn === true
        ? { runState: 'idle' as const, activeTurn: false, pendingApproval: false }
        : undefined)
      const sig = `${await statSig(path.join(logDir, 'prompts.json'))}|${await statSig(taskDir)}|${
        liveStatus?.runState ?? ''
      }|${liveStatus?.statusExpiresAtMs ?? ''}`
      if (cached && cached.sig === sig && !hasExpiredActiveTurn([cached.session], nowMs)) {
        const refreshed = applySessionLiveStatus(cached.session, liveStatus)
        this.aidenDirCache.set(sessionId, { sig, session: refreshed })
        sessions.push(refreshed)
        if (refreshed.projectId && refreshed.projectName && !projectsMap.has(refreshed.projectId)) {
          projectsMap.set(refreshed.projectId, {
            id: refreshed.projectId,
            name: refreshed.projectName,
            rootPath: refreshed.cwd,
          })
        }
        continue
      }

      let cwd = this.fallbackCwd
      let title: string | undefined
      let preview: string | undefined
      let modelId = 'aiden'
      let mtimeMs = 0

      try {
        const agentLogPath = path.join(logDir, 'agent.log')
        if (existsSync(agentLogPath)) {
          const st = await stat(agentLogPath)
          mtimeMs = Math.max(mtimeMs, st.mtimeMs)
          const prefix = (await readFile(agentLogPath, 'utf8')).slice(0, 2048)
          const cwdMatch = /\[cwd:([^\]]+)\]/u.exec(prefix)
          if (cwdMatch && cwdMatch[1]!.startsWith('/')) cwd = cwdMatch[1]!.trim()
        }
      } catch {
        // Optional agent.log.
      }

      try {
        const promptsFile = path.join(logDir, 'prompts.json')
        if (existsSync(promptsFile)) {
          const st = await stat(promptsFile)
          mtimeMs = Math.max(mtimeMs, st.mtimeMs)
          const parsed = JSON.parse(await readFile(promptsFile, 'utf8')) as unknown
          if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === 'object') {
            const firstGroup = parsed[0] as { model_name?: unknown; prompts?: unknown }
            if (typeof firstGroup.model_name === 'string' && firstGroup.model_name.trim()) {
              modelId = firstGroup.model_name.trim()
            }
            if (Array.isArray(firstGroup.prompts)) {
              for (const p of firstGroup.prompts) {
                const obj = p as { role?: unknown; content?: unknown }
                if ((obj?.role === 'human' || obj?.role === 'user') && typeof obj.content === 'string') {
                  const cleaned = obj.content.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, '').trim()
                  if (cleaned) {
                    preview = cleanSingleLinePreview(cleaned)
                    title = cleanSingleLinePreview(cleaned.split('\n')[0], 100)
                    break
                  }
                }
              }
            }
          }
        }
      } catch {
        // Optional prompts.json.
      }

      if (!title && existsSync(taskDir)) {
        try {
          const st = await stat(taskDir)
          mtimeMs = Math.max(mtimeMs, st.mtimeMs)
          const taskFiles = (await readdir(taskDir)).filter(f => /^task-\d+\.json$/u.test(f)).sort()
          if (taskFiles[0]) {
            const t1 = JSON.parse(await readFile(path.join(taskDir, taskFiles[0]), 'utf8')) as {
              subject?: unknown
              description?: unknown
              updatedAt?: unknown
            }
            if (typeof t1.subject === 'string' && t1.subject.trim()) title = t1.subject.trim()
            if (typeof t1.description === 'string') preview = cleanSingleLinePreview(t1.description)
            if (typeof t1.updatedAt === 'number') mtimeMs = Math.max(mtimeMs, t1.updatedAt)
          }
        } catch {
          // Optional tasks.
        }
      }

      if (!title && !preview) continue
      const base = cwd !== this.fallbackCwd && cwd !== '/' ? workspaceBasename(cwd) : undefined
      const projectId = base ? `cwd:${cwd.replace(/\/+$/u, '')}` : undefined
      if (projectId && base && !projectsMap.has(projectId)) {
        projectsMap.set(projectId, { id: projectId, name: base, rootPath: cwd })
      }
      const built: LocalIndexedSession = applySessionLiveStatus({
        runtime: 'aiden',
        runtimeLabel: 'Aiden',
        providerId: AIDEN_LOCAL_PROVIDER_ID,
        remoteSessionId: sessionId,
        hostId: AIDEN_LOCAL_PROVIDER_ID,
        modelId,
        cwd,
        title: title ?? preview ?? sessionId.slice(0, 8),
        ...(preview ? { preview } : {}),
        state: 'active',
        pinned: false,
        archived: false,
        ...(projectId && base ? { projectId, projectName: base } : {}),
        ...(mtimeMs > 0 ? { updatedAt: new Date(mtimeMs).toISOString() } : {}),
        sortTimestampMs: mtimeMs,
        transcriptPath: primaryDir,
        transcriptFormat: 'aiden-dir',
        topLevel: true,
        searchBlob: buildSearchBlob([sessionId, AIDEN_LOCAL_PROVIDER_ID, 'aiden', modelId, title, preview, cwd, base]),
      }, liveStatus)
      this.aidenDirCache.set(sessionId, { sig, session: built })
      sessions.push(built)
    }

    this.aidenFingerprint = fp
    this.aidenBatch = { sessions, groups: [], projects: [...projectsMap.values()] }
    return this.aidenBatch
  }

  resolveDirectTranscript(
    providerId: string,
    sessionId: string,
  ): {
    readonly format: 'agy-transcript' | 'claude-jsonl' | 'aiden-dir'
    readonly path: string
    readonly runtime: 'agy' | 'claude-code' | 'aiden'
    readonly runtimeLabel: string
  } | undefined {
    if (!/^[A-Za-z0-9._-]{4,128}$/u.test(sessionId)) return undefined
    if (this.roots.antigravityHome) {
      const agyFile = path.join(
        this.roots.antigravityHome,
        'brain',
        sessionId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      )
      if (
        existsSync(agyFile)
        && (providerId === AGY_LOCAL_PROVIDER_ID || providerId === 'agy' || providerId.startsWith('acp-agy-')
          || providerId !== CLAUDE_LOCAL_PROVIDER_ID)
      ) {
        return { format: 'agy-transcript', path: agyFile, runtime: 'agy', runtimeLabel: 'Antigravity' }
      }
    }
    if (this.roots.aidenHome) {
      const aidenPrompts = path.join(this.roots.aidenHome, 'log', sessionId, 'prompts.json')
      if (existsSync(aidenPrompts)) {
        return { format: 'aiden-dir', path: path.dirname(aidenPrompts), runtime: 'aiden', runtimeLabel: 'Aiden' }
      }
      const aidenTasks = path.join(this.roots.aidenHome, 'tasks', sessionId)
      if (existsSync(aidenTasks)) {
        return { format: 'aiden-dir', path: aidenTasks, runtime: 'aiden', runtimeLabel: 'Aiden' }
      }
    }
    return undefined
  }
}
