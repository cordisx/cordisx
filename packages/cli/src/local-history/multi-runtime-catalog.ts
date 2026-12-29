import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  CordisXContextSourceItem,
  CordisXNativeGroupSummary,
  CordisXNativeProjectSummary,
  CordisXPlatformResult,
  CordisXPlatformSessionRef,
  CordisXSessionPage,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskReadInput,
  CordisXTasksListInput,
} from '../platform-contracts.js'
import { normalizedPath } from '../renderer/platform/platform-permission-types.js'
import { CodexLocalDiscovery, resolveExistingCodexRolloutPath } from './codex-discovery.js'
import {
  AGY_LOCAL_PROVIDER_ID,
  AIDEN_LOCAL_PROVIDER_ID,
  CLAUDE_LOCAL_PROVIDER_ID,
  ExternalRuntimesDiscovery,
} from './external-runtimes-discovery.js'
import { readCodexRolloutContextSources } from './transcript-codex-context-sources.js'
import { readTranscriptTail } from './transcript-parsers.js'
import { readTranscriptTimelineIndex } from './timeline-index.js'
import { type LocalHistoryDiscoveryOptions, type LocalIndexedSession, toSessionSummary } from './types.js'

const PERSISTED_CACHE_FILE = 'local-session-index-v2.json'
const DEFAULT_PAGE_LIMIT = 30

interface PersistedIndexFileV1 {
  readonly version: 1
  readonly fingerprint: string
  readonly sessions: readonly LocalIndexedSession[]
  readonly groups: readonly CordisXNativeGroupSummary[]
  readonly projects: readonly CordisXNativeProjectSummary[]
}

interface PaginationCursorState {
  readonly fingerprint: string
  readonly queryKey: string
  readonly snapshotId: string
  readonly liveExtras: readonly CordisXSessionSummary[]
  readonly indexedItems: readonly LocalIndexedSession[]
  readonly liveOffset: number
  readonly indexedOffset: number
  readonly expiresAt: number
}

function isPinnedSectionLabel(name: string | undefined): boolean {
  if (!name) return false
  const lower = name.trim().toLocaleLowerCase()
  return lower === 'pinned' || lower === '置顶' || lower === 'starred'
}

function mergeCompleteGroupsAndProjects(
  sessions: readonly LocalIndexedSession[],
  rawGroups: readonly CordisXNativeGroupSummary[],
  rawProjects: readonly CordisXNativeProjectSummary[],
): {
  readonly groups: readonly CordisXNativeGroupSummary[]
  readonly projects: readonly CordisXNativeProjectSummary[]
} {
  const seenGroupNames = new Set<string>()
  const groups: CordisXNativeGroupSummary[] = []
  for (const grp of rawGroups) {
    if (isPinnedSectionLabel(grp.name)) continue
    const lower = grp.name.trim().toLocaleLowerCase()
    if (!lower || seenGroupNames.has(lower)) continue
    seenGroupNames.add(lower)
    groups.push(grp)
  }

  const seenProjectNames = new Set<string>()
  const projects: CordisXNativeProjectSummary[] = []
  for (const proj of rawProjects) {
    const lower = proj.name.trim().toLocaleLowerCase()
    if (!lower || seenProjectNames.has(lower)) continue
    seenProjectNames.add(lower)
    projects.push(proj)
  }

  for (const session of sessions) {
    if (!session.topLevel || session.archived) continue
    if (session.groupName && !isPinnedSectionLabel(session.groupName)) {
      const lower = session.groupName.trim().toLocaleLowerCase()
      if (lower && !seenGroupNames.has(lower)) {
        seenGroupNames.add(lower)
        groups.push({
          id: session.groupId ?? `group:${lower}`,
          name: session.groupName.trim(),
          runtime: session.runtime,
        })
      }
    }
    if (session.projectName) {
      const lower = session.projectName.trim().toLocaleLowerCase()
      if (lower && !seenProjectNames.has(lower)) {
        seenProjectNames.add(lower)
        projects.push({
          id: session.projectId ?? `cwd:${session.cwd}`,
          name: session.projectName.trim(),
          ...(session.cwd && session.cwd !== '/' ? { rootPath: session.cwd } : {}),
        })
      }
    }
  }

  return { groups, projects }
}

function buildFirstLevelCatalogMeta(input: {
  readonly baseGroups: readonly CordisXNativeGroupSummary[]
  readonly baseProjects: readonly CordisXNativeProjectSummary[]
  readonly indexedRegular: readonly LocalIndexedSession[]
  readonly liveExtras: readonly CordisXSessionSummary[]
}): {
  readonly nativeGroups: readonly CordisXNativeGroupSummary[]
  readonly nativeProjects: readonly CordisXNativeProjectSummary[]
  readonly ungroupedCount: number
} {
  const groupCounts = new Map<string, number>()
  const projectDirectCounts = new Map<string, number>()
  const projectTotalCounts = new Map<string, number>()
  const extraGroups = new Map<string, CordisXNativeGroupSummary>()
  const extraProjects = new Map<string, CordisXNativeProjectSummary>()
  const knownGroupNames = new Set(input.baseGroups.map(g => g.name.trim().toLocaleLowerCase()))
  const knownProjectNames = new Set(input.baseProjects.map(p => p.name.trim().toLocaleLowerCase()))
  let ungroupedCount = 0

  const countSession = (entry: {
    readonly pinned?: boolean
    readonly groupId?: string
    readonly groupName?: string
    readonly projectId?: string
    readonly projectName?: string
    readonly cwd?: string
    readonly runtime?: string
  }) => {
    if (entry.pinned) return
    const groupName = entry.groupName?.trim()
    const hasGroup = Boolean(groupName && !isPinnedSectionLabel(groupName))
    const projectName = entry.projectName?.trim()
    if (hasGroup && groupName) {
      const lower = groupName.toLocaleLowerCase()
      groupCounts.set(lower, (groupCounts.get(lower) ?? 0) + 1)
      if (!knownGroupNames.has(lower) && !extraGroups.has(lower)) {
        extraGroups.set(lower, {
          id: entry.groupId ?? `group:${lower}`,
          name: groupName,
          runtime: entry.runtime ?? 'codex',
        })
      }
    }
    if (projectName) {
      const lower = projectName.toLocaleLowerCase()
      projectTotalCounts.set(lower, (projectTotalCounts.get(lower) ?? 0) + 1)
      if (!hasGroup) {
        projectDirectCounts.set(lower, (projectDirectCounts.get(lower) ?? 0) + 1)
      }
      if (!knownProjectNames.has(lower) && !extraProjects.has(lower)) {
        extraProjects.set(lower, {
          id: entry.projectId ?? `cwd:${entry.cwd ?? '/'}`,
          name: projectName,
          ...(entry.cwd && entry.cwd !== '/' ? { rootPath: entry.cwd } : {}),
        })
      }
    }
    if (!hasGroup && !projectName) {
      ungroupedCount += 1
    }
  }

  for (const s of input.indexedRegular) countSession(s)
  for (const s of input.liveExtras) {
    countSession({
      pinned: s.pinned === true,
      ...(s.groupId ? { groupId: s.groupId } : {}),
      ...(s.groupName ? { groupName: s.groupName } : {}),
      ...(s.projectId ? { projectId: s.projectId } : {}),
      ...(s.projectName ? { projectName: s.projectName } : {}),
      cwd: s.cwd,
      runtime: s.runtime ?? s.runtimeId ?? 'codex',
    })
  }

  const nativeGroups = [...input.baseGroups, ...extraGroups.values()].map(group => {
    const lower = group.name.trim().toLocaleLowerCase()
    return {
      ...group,
      sessionCount: groupCounts.get(lower) ?? 0,
    }
  })

  const nativeProjects = [...input.baseProjects, ...extraProjects.values()].map(project => {
    const lower = project.name.trim().toLocaleLowerCase()
    return {
      ...project,
      sessionCount: projectDirectCounts.get(lower) ?? 0,
      totalSessionCount: projectTotalCounts.get(lower) ?? 0,
    }
  })

  return { nativeGroups, nativeProjects, ungroupedCount }
}

function compareIndexedSessions(a: LocalIndexedSession, b: LocalIndexedSession): number {
  if (b.sortTimestampMs !== a.sortTimestampMs) return b.sortTimestampMs - a.sortTimestampMs
  return `${a.providerId}\0${a.remoteSessionId}`.localeCompare(`${b.providerId}\0${b.remoteSessionId}`)
}

function summarySortTimestampMs(summary: CordisXSessionSummary): number {
  const raw = summary.updatedAt ?? summary.createdAt
  if (!raw) return 0
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : 0
}

function compareLiveSummaries(a: CordisXSessionSummary, b: CordisXSessionSummary): number {
  const diff = summarySortTimestampMs(b) - summarySortTimestampMs(a)
  if (diff !== 0) return diff
  return `${a.ref.providerId}\0${a.ref.remoteSessionId}`.localeCompare(`${b.ref.providerId}\0${b.ref.remoteSessionId}`)
}

function takeMergedRegularPage(
  liveExtras: readonly CordisXSessionSummary[],
  indexedItems: readonly LocalIndexedSession[],
  startLiveOffset: number,
  startIndexedOffset: number,
  limit: number,
): {
  readonly items: CordisXSessionSummary[]
  readonly liveOffset: number
  readonly indexedOffset: number
  readonly hasMore: boolean
} {
  const items: CordisXSessionSummary[] = []
  let li = startLiveOffset
  let ii = startIndexedOffset
  while (items.length < limit && (li < liveExtras.length || ii < indexedItems.length)) {
    if (ii >= indexedItems.length) items.push(liveExtras[li++]!)
    else if (li >= liveExtras.length) items.push(toSessionSummary(indexedItems[ii++]!))
    else {
      const live = liveExtras[li]!
      const indexed = indexedItems[ii]!
      const tsDiff = summarySortTimestampMs(live) - indexed.sortTimestampMs
      const pickLive = tsDiff > 0
        || (tsDiff === 0
          && `${live.ref.providerId}\0${live.ref.remoteSessionId}`.localeCompare(
              `${indexed.providerId}\0${indexed.remoteSessionId}`,
            ) <= 0)
      items.push(pickLive ? liveExtras[li++]! : toSessionSummary(indexedItems[ii++]!))
    }
  }
  return {
    items,
    liveOffset: li,
    indexedOffset: ii,
    hasMore: li < liveExtras.length || ii < indexedItems.length,
  }
}

function comparePinnedSessions(a: LocalIndexedSession, b: LocalIndexedSession): number {
  if (a.pinnedOrder !== undefined && b.pinnedOrder !== undefined && a.pinnedOrder !== b.pinnedOrder) {
    return a.pinnedOrder - b.pinnedOrder
  }
  if (a.pinnedOrder !== undefined && b.pinnedOrder === undefined) return -1
  if (a.pinnedOrder === undefined && b.pinnedOrder !== undefined) return 1
  return compareIndexedSessions(a, b)
}

/**
 * Normalizes pasted task URIs (`codex://threads/<id>`, `conversation://<id>`,
 * `<provider>::<id>`, or web URLs with `sessionId=...`) into a clean needle.
 */
export function extractSearchQueryTarget(rawSearch: string): {
  readonly needle: string
  readonly exactIdHint?: string
} {
  const trimmed = rawSearch.trim()
  if (!trimmed) return { needle: '' }

  const uriMatch =
    /^(?:codex:\/\/(?:threads|tasks)\/|codex:task\/|conversation:\/\/|claude:\/\/|aiden:\/\/)([A-Za-z0-9._-]+)/iu.exec(
      trimmed,
    )
  if (uriMatch) {
    const id = uriMatch[1]!.toLocaleLowerCase()
    return { needle: id, exactIdHint: id }
  }

  const urlParamMatch = /[?&](?:p\.)?sessionId=(?:%22|")?([0-9a-f]{8}-[0-9a-f-]{27})(?:%22|")?/iu.exec(trimmed)
  if (urlParamMatch) {
    const id = urlParamMatch[1]!.toLocaleLowerCase()
    return { needle: id, exactIdHint: id }
  }

  const compositeMatch = /^([A-Za-z0-9._:-]+)::([A-Za-z0-9._-]+)$/u.exec(trimmed)
  if (compositeMatch) {
    const id = compositeMatch[2]!.toLocaleLowerCase()
    return { needle: id, exactIdHint: id }
  }

  const lower = trimmed.toLocaleLowerCase()
  const isUuidLike = /^[0-9a-f]{8}-[0-9a-f-]{4,28}$/u.test(lower)
  return {
    needle: lower,
    ...(isUuidLike ? { exactIdHint: lower } : {}),
  }
}

function providerMatchesFilter(
  sessionProviderId: string,
  runtime: string,
  requestedProviders: ReadonlySet<string>,
): boolean {
  if (requestedProviders.has(sessionProviderId)) return true
  if (runtime === 'agy' && (requestedProviders.has('agy') || requestedProviders.has(AGY_LOCAL_PROVIDER_ID))) return true
  if (
    runtime === 'claude-code'
    && (requestedProviders.has('claude-code') || requestedProviders.has(CLAUDE_LOCAL_PROVIDER_ID))
  ) {
    return true
  }
  if (runtime === 'aiden' && (requestedProviders.has('aiden') || requestedProviders.has(AIDEN_LOCAL_PROVIDER_ID))) {
    return true
  }
  if (runtime === 'codex' && requestedProviders.has('codex')) return true
  return false
}

export class LocalMultiRuntimeHistoryCatalog {
  private readonly codex?: CodexLocalDiscovery
  private readonly external: ExternalRuntimesDiscovery
  private readonly now: () => number
  private readonly cursors = new Map<string, PaginationCursorState>()

  private lastCombinedFingerprint = ''
  private sessions: readonly LocalIndexedSession[] = []
  private byCompositeKey = new Map<string, LocalIndexedSession>()
  private bySessionId = new Map<string, LocalIndexedSession[]>()
  private groups: readonly CordisXNativeGroupSummary[] = []
  private projects: readonly CordisXNativeProjectSummary[] = []
  private diskHydrated = false
  private activeRefresh: Promise<void> | undefined
  private persistQueue: Promise<void> = Promise.resolve()
  private closed = false

  constructor(private readonly options: LocalHistoryDiscoveryOptions) {
    this.now = options.now ?? Date.now
    if (options.codexHome) {
      this.codex = new CodexLocalDiscovery(options.codexHome)
    }
    this.external = new ExternalRuntimesDiscovery({
      ...(options.antigravityHome ? { antigravityHome: options.antigravityHome } : {}),
      ...(options.claudeHome ? { claudeHome: options.claudeHome } : {}),
      ...(options.aidenHome ? { aidenHome: options.aidenHome } : {}),
      ...(options.codexHome ? { defaultCwd: path.dirname(options.codexHome) } : {}),
    })
    if (options.prewarm !== false) {
      void this.ensureFresh().catch(() => undefined)
    }
  }

  private get cacheFilePath(): string | undefined {
    return this.options.cacheDirectory ? path.join(this.options.cacheDirectory, PERSISTED_CACHE_FILE) : undefined
  }

  private rebuildLookupMaps(sessions: readonly LocalIndexedSession[]): void {
    const byKey = new Map<string, LocalIndexedSession>()
    const byId = new Map<string, LocalIndexedSession[]>()
    for (const item of sessions) {
      byKey.set(`${item.providerId}\0${item.remoteSessionId}`, item)
      const list = byId.get(item.remoteSessionId) ?? []
      list.push(item)
      byId.set(item.remoteSessionId, list)
    }
    this.sessions = sessions
    this.byCompositeKey = byKey
    this.bySessionId = byId
  }

  private async tryHydrateFromPersistedCache(expectedFingerprint: string): Promise<boolean> {
    if (this.diskHydrated) return false
    this.diskHydrated = true
    const file = this.cacheFilePath
    if (!file || !existsSync(file)) return false
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<PersistedIndexFileV1>
      if (
        parsed.version !== 1
        || parsed.fingerprint !== expectedFingerprint
        || !Array.isArray(parsed.sessions)
        || !Array.isArray(parsed.groups)
        || !Array.isArray(parsed.projects)
      ) {
        return false
      }
      this.lastCombinedFingerprint = expectedFingerprint
      const completeMeta = mergeCompleteGroupsAndProjects(parsed.sessions, parsed.groups, parsed.projects)
      this.groups = completeMeta.groups
      this.projects = completeMeta.projects
      this.rebuildLookupMaps(parsed.sessions)
      return true
    } catch {
      return false
    }
  }

  private schedulePersist(
    fingerprint: string,
    sessions: readonly LocalIndexedSession[],
    groups: readonly CordisXNativeGroupSummary[],
    projects: readonly CordisXNativeProjectSummary[],
  ): void {
    const file = this.cacheFilePath
    if (!file || this.closed) return
    const payload: PersistedIndexFileV1 = { version: 1, fingerprint, sessions, groups, projects }
    this.persistQueue = this.persistQueue.then(async () => {
      if (this.closed) return
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, JSON.stringify(payload), { mode: 0o600 })
      await rename(tmp, file)
    }).catch(() => undefined)
  }

  async ensureFresh(): Promise<void> {
    if (this.activeRefresh) {
      await this.activeRefresh
      return
    }
    const task = (async () => {
      const [codexFp, extFp] = await Promise.all([
        this.codex ? this.codex.fingerprint() : Promise.resolve('no-codex'),
        this.external.fingerprint(),
      ])
      const combinedFp = `${codexFp}||${extFp}`
      if (combinedFp === this.lastCombinedFingerprint && this.sessions.length > 0) return

      if (!this.diskHydrated && await this.tryHydrateFromPersistedCache(combinedFp)) {
        return
      }
      this.diskHydrated = true

      const [codexBatch, extBatch] = await Promise.all([
        this.codex ? this.codex.discover() : Promise.resolve({ sessions: [], groups: [], projects: [] }),
        this.external.discoverAll(),
      ])

      const merged = [...codexBatch.sessions, ...extBatch.sessions].sort(compareIndexedSessions)
      const completeMeta = mergeCompleteGroupsAndProjects(
        merged,
        [...codexBatch.groups, ...extBatch.groups],
        [...codexBatch.projects, ...extBatch.projects],
      )

      this.lastCombinedFingerprint = combinedFp
      this.groups = completeMeta.groups
      this.projects = completeMeta.projects
      this.rebuildLookupMaps(merged)
      this.schedulePersist(combinedFp, merged, completeMeta.groups, completeMeta.projects)
    })()

    this.activeRefresh = task
    try {
      await task
    } finally {
      if (this.activeRefresh === task) this.activeRefresh = undefined
    }
  }

  knownProviderIdsSync(): readonly string[] {
    const ids = new Set<string>()
    for (const s of this.sessions) ids.add(s.providerId)
    return [...ids].sort()
  }

  async knownProviderIds(): Promise<readonly string[]> {
    await this.ensureFresh()
    return this.knownProviderIdsSync()
  }

  async listIndexedSessions(): Promise<readonly LocalIndexedSession[]> {
    await this.ensureFresh()
    return this.sessions
  }

  hasSessionForProvider(providerId: string): boolean {
    for (const s of this.sessions) {
      if (s.providerId === providerId) return true
    }
    return [
      'openai',
      'codex',
      'agy',
      AGY_LOCAL_PROVIDER_ID,
      'claude-code',
      CLAUDE_LOCAL_PROVIDER_ID,
      'aiden',
      AIDEN_LOCAL_PROVIDER_ID,
    ].includes(providerId)
  }

  /**
   * Merges live runtime summaries (e.g. brand-new in-memory ACP/Fleet/Channel tasks)
   * with the warm multi-runtime disk index and serves sub-30ms cursor-paginated pages.
   */
  async list(
    input: CordisXTasksListInput = {},
    extraLiveSummaries: readonly CordisXSessionSummary[] = [],
    shadowedAgyNativeIds?: ReadonlySet<string>,
    extraNativeMeta?: {
      readonly nativeGroups?: readonly CordisXNativeGroupSummary[]
      readonly nativeProjects?: readonly CordisXNativeProjectSummary[]
    },
  ): Promise<CordisXPlatformResult<CordisXSessionPage>> {
    if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 500)) {
      return { ok: false, error: { code: 'invalid-request', message: 'Task page limit is invalid' } }
    }
    const now = this.now()
    for (const [id, cur] of this.cursors) {
      if (cur.expiresAt <= now) this.cursors.delete(id)
    }

    const limit = input.limit ?? DEFAULT_PAGE_LIMIT
    const targetGroupLower = input.groupName?.trim().toLocaleLowerCase() || undefined
    const targetProjectLower = input.projectName?.trim().toLocaleLowerCase() || undefined
    const ungroupedOnly = input.ungroupedOnly === true
    const queryWithoutCursor: Omit<CordisXTasksListInput, 'cursor'> = {
      ...(input.providerIds !== undefined ? { providerIds: [...input.providerIds] } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.searchTerm !== undefined ? { searchTerm: input.searchTerm } : {}),
      limit,
      ...(input.includeArchived !== undefined ? { includeArchived: input.includeArchived } : {}),
      ...(input.includePinned !== undefined ? { includePinned: input.includePinned } : {}),
      ...(input.groupName !== undefined ? { groupName: input.groupName } : {}),
      ...(input.projectName !== undefined ? { projectName: input.projectName } : {}),
      ...(input.ungroupedOnly !== undefined ? { ungroupedOnly: input.ungroupedOnly } : {}),
    }
    const queryKey = JSON.stringify({
      providers: [...(input.providerIds ?? [])].sort(),
      cwd: input.cwd ?? null,
      searchTerm: input.searchTerm ?? null,
      limit,
      includeArchived: input.includeArchived === true,
      includePinned: input.includePinned !== false,
      groupName: targetGroupLower ?? null,
      projectName: targetProjectLower ?? null,
      ungroupedOnly,
    })

    if (input.cursor !== undefined) {
      const state = this.cursors.get(input.cursor)
      this.cursors.delete(input.cursor)
      if (!state || state.queryKey !== queryKey) {
        return {
          ok: false,
          error: { code: 'invalid-request', message: 'Task cursor is invalid, expired, or belongs to another query' },
        }
      }
      const page = takeMergedRegularPage(
        state.liveExtras,
        state.indexedItems,
        state.liveOffset,
        state.indexedOffset,
        limit,
      )
      let nextCursor: string | undefined
      if (page.hasMore) {
        nextCursor = randomUUID()
        this.cursors.set(nextCursor, {
          ...state,
          liveOffset: page.liveOffset,
          indexedOffset: page.indexedOffset,
          expiresAt: now + 10 * 60_000,
        })
      }
      return {
        ok: true,
        value: {
          contract: 'cordisx.platform-session-page/v1',
          schemaVersion: 1,
          query: queryWithoutCursor,
          snapshotId: state.snapshotId,
          ...(nextCursor ? { nextCursor } : {}),
          sessions: page.items,
        },
      }
    }

    await this.ensureFresh()

    const requestedProviders = input.providerIds?.length ? new Set(input.providerIds) : undefined
    const targetCwd = input.cwd !== undefined ? normalizedPath(input.cwd) : undefined
    const includeArchived = input.includeArchived === true
    const includePinnedFirst = input.includePinned !== false
    const { needle, exactIdHint } = input.searchTerm ? extractSearchQueryTarget(input.searchTerm) : { needle: '' }

    const matchesBucketFilter = (entry: { readonly groupName?: string; readonly projectName?: string }): boolean => {
      const cleanGroup = entry.groupName?.trim()
      const hasNonPinnedGroup = Boolean(cleanGroup && !isPinnedSectionLabel(cleanGroup))
      const cleanProject = entry.projectName?.trim()
      if (targetGroupLower) {
        if (!hasNonPinnedGroup || cleanGroup!.toLocaleLowerCase() !== targetGroupLower) return false
      }
      if (targetProjectLower) {
        if (!cleanProject || cleanProject.toLocaleLowerCase() !== targetProjectLower) return false
      }
      if (ungroupedOnly) {
        if (hasNonPinnedGroup) return false
        if (!targetProjectLower && cleanProject) return false
      }
      return true
    }

    const pinnedMatches: LocalIndexedSession[] = []
    const regularMatches: LocalIndexedSession[] = []

    for (const item of this.sessions) {
      if (item.providerId === 'agy-local' && shadowedAgyNativeIds?.has(item.remoteSessionId)) {
        continue
      }
      // Subagent child transcripts stay hidden from default browsing, but appear when searched by exact ID/URI!
      if (!item.topLevel && (!exactIdHint || !item.remoteSessionId.toLocaleLowerCase().includes(exactIdHint))) {
        continue
      }
      if (!includeArchived && item.archived) continue
      if (requestedProviders && !providerMatchesFilter(item.providerId, item.runtime, requestedProviders)) {
        continue
      }
      if (targetCwd && normalizedPath(item.cwd) !== targetCwd) continue
      if (needle && !item.searchBlob.includes(needle)) continue
      if (!matchesBucketFilter(item)) continue
      if (!includePinnedFirst && item.pinned && (targetGroupLower || targetProjectLower || ungroupedOnly)) continue

      if (includePinnedFirst && item.pinned) pinnedMatches.push(item)
      else regularMatches.push(item)
    }

    pinnedMatches.sort(comparePinnedSessions)

    const projectedByKey = new Map<string, CordisXSessionSummary>()
    for (const p of pinnedMatches) {
      const s = toSessionSummary(p)
      projectedByKey.set(`${s.ref.providerId}\0${s.ref.remoteSessionId}`, s)
    }

    // Merge any live in-memory summaries not yet flushed to disk (including Mesh peer sessions).
    const liveExtras: CordisXSessionSummary[] = []
    const livePinnedExtras: CordisXSessionSummary[] = []
    for (const live of extraLiveSummaries) {
      const k = `${live.ref.providerId}\0${live.ref.remoteSessionId}`
      if (projectedByKey.has(k) || this.byCompositeKey.has(k)) continue
      if (!includeArchived && live.state === 'archived') continue
      if (requestedProviders && !requestedProviders.has(live.ref.providerId)) continue
      if (targetCwd && normalizedPath(live.cwd) !== targetCwd) continue
      if (!matchesBucketFilter(live)) continue
      if (!includePinnedFirst && live.pinned === true && (targetGroupLower || targetProjectLower || ungroupedOnly)) {
        continue
      }
      if (needle) {
        const blob = [
          live.ref.remoteSessionId,
          live.ref.providerId,
          live.title,
          live.cwd,
          live.model.modelId,
          live.runtimeId,
        ]
          .filter(Boolean)
          .join('\n')
          .toLocaleLowerCase()
        if (!blob.includes(needle)) continue
      }
      const normalized: CordisXSessionSummary = {
        ...live,
        runtime: live.runtime ?? live.runtimeId ?? 'codex',
        pinned: live.pinned === true,
        archived: live.state === 'archived',
      }
      if (includePinnedFirst && live.pinned === true) livePinnedExtras.push(normalized)
      else liveExtras.push(normalized)
    }

    livePinnedExtras.sort((a, b) => {
      const ao = typeof a.pinnedOrder === 'number' ? a.pinnedOrder : Number.MAX_SAFE_INTEGER
      const bo = typeof b.pinnedOrder === 'number' ? b.pinnedOrder : Number.MAX_SAFE_INTEGER
      if (ao !== bo) return ao - bo
      return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')
    })
    liveExtras.sort(compareLiveSummaries)
    const pinnedSummaries = [...projectedByKey.values(), ...livePinnedExtras]
    const page1RegularCount = Math.max(limit, 1)
    const totalRegularCount = liveExtras.length + regularMatches.length
    const firstPage = takeMergedRegularPage(liveExtras, regularMatches, 0, 0, page1RegularCount)
    const firstPageSessions = [...pinnedSummaries, ...firstPage.items]
    const totalCount = pinnedSummaries.length + totalRegularCount

    const snapshotId = randomUUID()
    let nextCursor: string | undefined
    if (firstPage.hasMore) {
      nextCursor = randomUUID()
      this.cursors.set(nextCursor, {
        fingerprint: this.lastCombinedFingerprint,
        queryKey,
        snapshotId,
        liveExtras,
        indexedItems: regularMatches,
        liveOffset: firstPage.liveOffset,
        indexedOffset: firstPage.indexedOffset,
        expiresAt: now + 10 * 60_000,
      })
      if (this.cursors.size > 32) {
        this.cursors.delete(this.cursors.keys().next().value as string)
      }
    }

    const mergedGroupsByName = new Map<string, CordisXNativeGroupSummary>()
    for (const g of [...this.groups, ...(extraNativeMeta?.nativeGroups ?? [])]) {
      const key = g.name.trim().toLocaleLowerCase()
      if (key && !mergedGroupsByName.has(key)) mergedGroupsByName.set(key, g)
    }
    const mergedProjectsByName = new Map<string, CordisXNativeProjectSummary>()
    for (const p of [...this.projects, ...(extraNativeMeta?.nativeProjects ?? [])]) {
      const key = p.name.trim().toLocaleLowerCase()
      if (!key) continue
      const existing = mergedProjectsByName.get(key)
      if (!existing) mergedProjectsByName.set(key, p)
      else if (p.pinned === true && existing.pinned !== true) {
        mergedProjectsByName.set(key, { ...existing, pinned: true })
      }
    }
    const firstLevelMeta = buildFirstLevelCatalogMeta({
      baseGroups: [...mergedGroupsByName.values()],
      baseProjects: [...mergedProjectsByName.values()],
      indexedRegular: regularMatches,
      liveExtras,
    })

    return {
      ok: true,
      value: {
        contract: 'cordisx.platform-session-page/v1',
        schemaVersion: 1,
        query: queryWithoutCursor,
        snapshotId,
        ...(nextCursor ? { nextCursor } : {}),
        totalCount,
        ungroupedCount: firstLevelMeta.ungroupedCount,
        nativeGroups: firstLevelMeta.nativeGroups,
        nativeProjects: firstLevelMeta.nativeProjects,
        sessions: firstPageSessions,
      },
    }
  }

  enrichSummary(summary: CordisXSessionSummary): CordisXSessionSummary {
    const exact = this.byCompositeKey.get(`${summary.ref.providerId}\0${summary.ref.remoteSessionId}`)
      ?? this.bySessionId.get(summary.ref.remoteSessionId)?.[0]
    if (!exact) {
      return {
        ...summary,
        runtime: summary.runtime ?? summary.runtimeId ?? 'codex',
        pinned: summary.pinned === true,
        archived: summary.state === 'archived',
      }
    }
    const mergedTitle = exact.title ?? summary.title
    const { title: _oldTitle, ...summaryWithoutTitle } = summary
    return {
      ...toSessionSummary(exact, summary.ref.providerId),
      ...summaryWithoutTitle,
      ...(mergedTitle !== undefined ? { title: mergedTitle } : {}),
      runtime: exact.runtime,
      runtimeId: exact.runtime,
      runtimeLabel: exact.runtimeLabel,
      pinned: exact.pinned,
      ...(exact.pinnedOrder !== undefined ? { pinnedOrder: exact.pinnedOrder } : {}),
      archived: summary.state === 'archived' || exact.archived,
      ...(exact.projectId ? { projectId: exact.projectId } : {}),
      ...(exact.projectName ? { projectName: exact.projectName } : {}),
      ...(exact.groupId ? { groupId: exact.groupId } : {}),
      ...(exact.groupName ? { groupName: exact.groupName } : {}),
      ...(exact.groupOrder !== undefined ? { groupOrder: exact.groupOrder } : {}),
      ...(exact.preview ? { preview: exact.preview } : {}),
    }
  }

  /**
   * Unconditionally loads a local conversation's raw transcript from disk with bounded
   * EOF-backwards chunked tail pagination (< 30 MB memory, < 100ms latency even on 1 GB JSONL).
   */
  async read(
    input: CordisXTaskReadInput,
    options?: { readonly skipEnsureFresh?: boolean },
  ): Promise<CordisXPlatformResult<CordisXSessionProjection> | undefined> {
    const { providerId, remoteSessionId } = input.session
    const lookupEntry = (): LocalIndexedSession | undefined => {
      const exact = this.byCompositeKey.get(`${providerId}\0${remoteSessionId}`)
      if (exact) return exact
      const candidates = this.bySessionId.get(remoteSessionId)
      if (candidates && candidates.length > 0) {
        return candidates.find(c => providerMatchesFilter(c.providerId, c.runtime, new Set([providerId])))
          ?? candidates[0]
      }
      return undefined
    }

    const resolveTranscriptPath = (
      format: LocalIndexedSession['transcriptFormat'] | undefined,
      candidatePath: string | undefined,
    ): string | undefined => {
      if (format === 'codex-rollout') return resolveExistingCodexRolloutPath(candidatePath)
      return candidatePath && existsSync(candidatePath) ? candidatePath : undefined
    }

    let entry = options?.skipEnsureFresh ? lookupEntry() : undefined
    if (
      !options?.skipEnsureFresh
      || !entry
      || (entry.transcriptPath && !resolveTranscriptPath(entry.transcriptFormat, entry.transcriptPath))
    ) {
      await this.ensureFresh()
      entry = lookupEntry()
    }

    let transcriptFormat = entry?.transcriptFormat
    let transcriptPath = resolveTranscriptPath(transcriptFormat, entry?.transcriptPath)

    if (!transcriptPath) {
      if (this.codex) {
        const foundRollout = await this.codex.findRolloutFileById(remoteSessionId)
        if (foundRollout) {
          transcriptFormat = 'codex-rollout'
          transcriptPath = foundRollout
        }
      }
      if (!transcriptPath) {
        const directExt = this.external.resolveDirectTranscript(providerId, remoteSessionId)
        if (directExt) {
          transcriptFormat = directExt.format
          transcriptPath = directExt.path
          if (!entry) {
            entry = {
              runtime: directExt.runtime,
              runtimeLabel: directExt.runtimeLabel,
              providerId,
              remoteSessionId,
              hostId: providerId,
              modelId: directExt.runtime === 'agy' ? 'gemini' : directExt.runtime,
              cwd: '/',
              state: 'active',
              pinned: false,
              archived: false,
              sortTimestampMs: Date.now(),
              transcriptPath,
              transcriptFormat,
              topLevel: false,
              searchBlob: remoteSessionId,
            }
          }
        }
      }
    }

    if (!entry && (!transcriptPath || !transcriptFormat)) {
      return undefined
    }

    if (!transcriptPath || !transcriptFormat || !existsSync(transcriptPath)) {
      // Metadata exists in SQLite (e.g. a brand-new empty thread before rollout flush).
      const summary = toSessionSummary(entry!, providerId)
      return {
        ok: true,
        value: {
          ...summary,
          turns: [],
          hasOlderTurns: false,
          totalTurnCount: 0,
          timelineIndex: { totalTurns: 0, turns: [] },
          historySource: 'raw-transcript',
        },
      }
    }

    const includeTimelineIndex = input.beforeCursor === undefined
    const [tail, timelineIndex] = await Promise.all([
      readTranscriptTail(transcriptFormat, transcriptPath, {
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.beforeCursor !== undefined ? { beforeCursor: input.beforeCursor } : {}),
      }),
      includeTimelineIndex
        ? readTranscriptTimelineIndex(transcriptFormat, transcriptPath).catch(() => undefined)
        : Promise.resolve(undefined),
    ])

    const baseSummary: CordisXSessionSummary = entry
      ? toSessionSummary(entry, providerId)
      : {
        contract: 'cordisx.platform-session/v1',
        schemaVersion: 1,
        ref: { providerId, remoteSessionId },
        hostId: `codex-local:${providerId}`,
        runtime: 'codex',
        runtimeId: 'codex',
        runtimeLabel: 'Codex',
        model: { providerId, modelId: tail.detectedModelId ?? 'gpt-5' },
        cwd: tail.detectedCwd && tail.detectedCwd.startsWith('/') ? tail.detectedCwd : '/',
        ...(tail.detectedTitle ? { title: tail.detectedTitle } : {}),
        state: 'active',
        pinned: false,
        archived: false,
      }

    const resolvedModelId = baseSummary.model.modelId === 'gemini' || baseSummary.model.modelId === 'gpt-5'
      ? (tail.detectedModelId ?? baseSummary.model.modelId)
      : baseSummary.model.modelId
    const resolvedCwd = (baseSummary.cwd === '/' && tail.detectedCwd && tail.detectedCwd.startsWith('/'))
      ? tail.detectedCwd
      : baseSummary.cwd

    return {
      ok: true,
      value: {
        ...baseSummary,
        cwd: resolvedCwd,
        model: { providerId, modelId: resolvedModelId },
        ...(baseSummary.title ? {} : tail.detectedTitle ? { title: tail.detectedTitle } : {}),
        turns: tail.turns,
        hasOlderTurns: tail.hasOlderTurns,
        ...(tail.nextBeforeCursor ? { nextBeforeCursor: tail.nextBeforeCursor } : {}),
        ...(timelineIndex
          ? { totalTurnCount: timelineIndex.totalTurns, timelineIndex }
          : tail.totalTurnCount !== undefined
          ? { totalTurnCount: tail.totalTurnCount }
          : {}),
        ...(tail.contextSources?.length ? { contextSources: tail.contextSources } : {}),
        historySource: 'raw-transcript',
      },
    }
  }

  async readContextSources(ref: CordisXPlatformSessionRef): Promise<readonly CordisXContextSourceItem[] | undefined> {
    const entry = this.byCompositeKey.get(`${ref.providerId}\0${ref.remoteSessionId}`)
      ?? this.bySessionId.get(ref.remoteSessionId)?.[0]
    let transcriptPath = entry?.transcriptFormat === 'codex-rollout'
      ? resolveExistingCodexRolloutPath(entry.transcriptPath)
      : undefined
    if (!transcriptPath && this.codex) {
      transcriptPath = await this.codex.findRolloutFileById(ref.remoteSessionId)
    }
    if (!transcriptPath || !existsSync(transcriptPath)) return undefined
    const sources = await readCodexRolloutContextSources(transcriptPath)
    return sources.length > 0 ? sources : undefined
  }

  findSummary(ref: CordisXPlatformSessionRef): CordisXSessionSummary | undefined {
    const entry = this.byCompositeKey.get(`${ref.providerId}\0${ref.remoteSessionId}`)
      ?? this.bySessionId.get(ref.remoteSessionId)?.[0]
    return entry ? toSessionSummary(entry, ref.providerId) : undefined
  }

  shouldPreferRawRead(ref: CordisXPlatformSessionRef, thresholdBytes = 512 * 1024): boolean {
    const entry = this.byCompositeKey.get(`${ref.providerId}\0${ref.remoteSessionId}`)
      ?? this.bySessionId.get(ref.remoteSessionId)?.[0]
    if (!entry) return false
    if (entry.runtime !== 'codex') return true
    const resolvedPath = resolveExistingCodexRolloutPath(entry.transcriptPath)
    if (!resolvedPath) return false
    try {
      return statSync(resolvedPath).size >= thresholdBytes
    } catch {
      return false
    }
  }

  async flush(): Promise<void> {
    await this.persistQueue
  }

  close(): void {
    this.closed = true
    this.cursors.clear()
  }
}
