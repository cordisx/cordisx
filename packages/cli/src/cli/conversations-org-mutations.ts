import { randomUUID } from 'node:crypto'
import {
  cloneOrgDoc,
  CUSTOM_UNGROUPED_SECTION_ID,
  hasKnownSessionFields,
  isHiddenSubgroupSectionId,
  isPlainRecord,
  legacySessionKey,
  normalizeSidebarRulesState,
  parseSessionSelector,
  PINNED_SECTION_ID,
  resolveSessionRecordKey,
} from './conversations-org-rules.js'

export const GROUP_MODES = ['custom', 'project', 'model', 'runtime', 'tag'] as const
export type GroupMode = (typeof GROUP_MODES)[number]

export const MAX_GROUPS = 64
export const MAX_GROUP_NAME_LENGTH = 48
export const MAX_PINNED_PROJECTS = 64
export const MAX_TAG_LENGTH = 32
export const MAX_TAGS_PER_SESSION = 12
export const MAX_CUSTOM_TITLE_LENGTH = 80
export const MAX_ARCHIVED_SESSIONS = 200
export const MAX_SECTION_ORDER_ENTRIES = 256

const VALID_GROUP_MODES = new Set<string>(GROUP_MODES)

export interface OrgGroupRecord {
  readonly id: string
  readonly name: string
  readonly sectionId: string
}

export function normalizeGroupName(raw: string): string {
  return raw.trim().replace(/\s+/gu, ' ').slice(0, MAX_GROUP_NAME_LENGTH)
}

export function normalizeTag(raw: string): string {
  return raw.trim().replace(/\s+/gu, ' ').slice(0, MAX_TAG_LENGTH)
}

export function normalizeCustomTitle(raw: string): string {
  return raw.trim().replace(/\s+/gu, ' ').slice(0, MAX_CUSTOM_TITLE_LENGTH)
}

export function normalizeTags(rawTags: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of rawTags) {
    const clean = normalizeTag(raw)
    if (!clean) continue
    const dedupeKey = clean.toLocaleLowerCase()
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    result.push(clean)
    if (result.length >= MAX_TAGS_PER_SESSION) break
  }
  return result
}

export function normalizePinnedProjectKey(raw: string): string {
  const trimmed = raw.trim()
  const withoutPrefix = trimmed.startsWith('project:') ? trimmed.slice('project:'.length) : trimmed
  return withoutPrefix.trim().toLocaleLowerCase().slice(0, 128)
}

function readRawGroups(doc: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(doc.groups) ? doc.groups.filter(isPlainRecord) : []
}

function readOrderMap(doc: Record<string, unknown>): Record<string, string[]> {
  if (!isPlainRecord(doc.order)) return {}
  const out: Record<string, string[]> = {}
  for (const [k, v] of Object.entries(doc.order)) {
    if (Array.isArray(v)) out[k] = v.filter((item): item is string => typeof item === 'string')
  }
  return out
}

function readSectionOrderMap(doc: Record<string, unknown>): Record<string, string[]> {
  if (!isPlainRecord(doc.sectionOrder)) return {}
  const out: Record<string, string[]> = {}
  for (const [modeKey, list] of Object.entries(doc.sectionOrder)) {
    if (!VALID_GROUP_MODES.has(modeKey) || !Array.isArray(list)) continue
    const seen = new Set<string>()
    const clean: string[] = []
    for (const item of list) {
      if (typeof item === 'string' && item && item !== PINNED_SECTION_ID && !seen.has(item)) {
        seen.add(item)
        clean.push(item)
        if (clean.length >= MAX_SECTION_ORDER_ENTRIES) break
      }
    }
    if (clean.length > 0) out[modeKey] = clean
  }
  return out
}

function removeFromOrder(order: Record<string, string[]>, bucketId: string, canonical: string): void {
  const list = order[bucketId]
  if (!list || !list.includes(canonical)) return
  const filtered = list.filter(item => item !== canonical)
  if (filtered.length > 0) order[bucketId] = filtered
  else delete order[bucketId]
}

function prependToOrder(order: Record<string, string[]>, bucketId: string, canonical: string): void {
  const list = order[bucketId] ?? []
  order[bucketId] = [canonical, ...list.filter(item => item !== canonical)]
}

function ensureSessionRecord(
  sessions: Record<string, unknown>,
  selectorInput: string,
  explicitProvider?: string,
): { readonly key: string; readonly entry: Record<string, unknown> } {
  const selector = parseSessionSelector(selectorInput, explicitProvider)
  const resolved = resolveSessionRecordKey(sessions, selector)
  if (resolved.legacyKey) delete sessions[resolved.legacyKey]
  const entry: Record<string, unknown> = resolved.existing
    ? { ...resolved.existing }
    : { ref: { providerId: selector.providerId!, remoteSessionId: selector.remoteSessionId } }
  return { key: resolved.key, entry }
}

function commitSessionRecord(
  sessions: Record<string, unknown>,
  canonicalKey: string,
  entry: Record<string, unknown>,
): void {
  if (hasKnownSessionFields(entry)) sessions[canonicalKey] = entry
  else delete sessions[canonicalKey]
}

export function applySetGroupMode(
  doc: Record<string, unknown>,
  mode: string,
): { readonly nextDoc: Record<string, unknown>; readonly groupMode: GroupMode; readonly changed: boolean } {
  if (!VALID_GROUP_MODES.has(mode)) {
    throw new Error(`Invalid group mode "${mode}". Expected one of: ${GROUP_MODES.join(', ')}`)
  }
  const nextDoc = cloneOrgDoc(doc)
  const prev = typeof nextDoc.groupMode === 'string' ? nextDoc.groupMode : 'custom'
  nextDoc.groupMode = mode
  return { nextDoc, groupMode: mode as GroupMode, changed: prev !== mode }
}

export function resolveGroupInDoc(
  doc: Record<string, unknown>,
  groupSelector: string,
): { readonly index: number; readonly group: Record<string, unknown>; readonly id: string; readonly name: string } {
  const trimmed = groupSelector.trim()
  if (!trimmed) throw new Error('Group identifier cannot be empty.')
  const rawId = trimmed.startsWith('custom:') && trimmed.length > 'custom:'.length
    ? trimmed.slice('custom:'.length)
    : trimmed
  const groups = readRawGroups(doc)
  const byId = groups.findIndex(g => g.id === rawId)
  if (byId >= 0) {
    const group = groups[byId]!
    return { index: byId, group, id: String(group.id), name: String(group.name ?? '') }
  }
  const lower = trimmed.toLocaleLowerCase()
  const matches = groups
    .map((group, index) => ({ index, group }))
    .filter(({ group }) => typeof group.name === 'string' && group.name.trim().toLocaleLowerCase() === lower)
  if (matches.length === 1) {
    const found = matches[0]!
    return { index: found.index, group: found.group, id: String(found.group.id), name: String(found.group.name) }
  }
  if (matches.length > 1) {
    throw new Error(`Multiple groups match "${trimmed}". Specify the exact group id instead.`)
  }
  throw new Error(`Group "${trimmed}" not found.`)
}

export function applyCreateGroup(
  doc: Record<string, unknown>,
  rawName: string,
  options: { readonly id?: string; readonly ifNotExists?: boolean } = {},
): { readonly nextDoc: Record<string, unknown>; readonly group: OrgGroupRecord; readonly created: boolean } {
  const name = normalizeGroupName(rawName)
  if (!name) throw new Error('Group name cannot be empty.')
  const nextDoc = cloneOrgDoc(doc)
  const groups = readRawGroups(nextDoc)
  if (options.ifNotExists) {
    const lower = name.toLocaleLowerCase()
    const existing = groups.find(
      g => typeof g.id === 'string' && typeof g.name === 'string' && g.name.trim().toLocaleLowerCase() === lower,
    )
    if (existing) {
      const id = String(existing.id)
      return { nextDoc, group: { id, name: String(existing.name), sectionId: `custom:${id}` }, created: false }
    }
  }
  if (groups.length >= MAX_GROUPS) {
    throw new Error(`Maximum of ${MAX_GROUPS} custom groups reached.`)
  }
  const id = (options.id?.trim() || `grp-${randomUUID()}`).slice(0, 96)
  if (groups.some(g => g.id === id)) {
    throw new Error(`Group id "${id}" already exists.`)
  }
  const created = { id, name }
  nextDoc.groups = [...groups, created]
  return { nextDoc, group: { id, name, sectionId: `custom:${id}` }, created: true }
}

export function applyRenameGroup(
  doc: Record<string, unknown>,
  groupSelector: string,
  rawNewName: string,
): { readonly nextDoc: Record<string, unknown>; readonly group: OrgGroupRecord; readonly changed: boolean } {
  const name = normalizeGroupName(rawNewName)
  if (!name) throw new Error('New group name cannot be empty.')
  const nextDoc = cloneOrgDoc(doc)
  const resolved = resolveGroupInDoc(nextDoc, groupSelector)
  const changed = resolved.name !== name
  if (changed) {
    const groups = readRawGroups(nextDoc)
    groups[resolved.index] = { ...resolved.group, name }
    nextDoc.groups = groups
  }
  return {
    nextDoc,
    group: { id: resolved.id, name, sectionId: `custom:${resolved.id}` },
    changed,
  }
}

export function applyDeleteGroup(
  doc: Record<string, unknown>,
  groupSelector: string,
): {
  readonly nextDoc: Record<string, unknown>
  readonly deleted: OrgGroupRecord
  readonly clearedSessions: number
  readonly removedRules: number
} {
  const nextDoc = cloneOrgDoc(doc)
  const resolved = resolveGroupInDoc(nextDoc, groupSelector)
  const removedSectionId = `custom:${resolved.id}`
  const groups = readRawGroups(nextDoc).filter((_, index) => index !== resolved.index)
  nextDoc.groups = groups

  const sessions = isPlainRecord(nextDoc.sessions) ? nextDoc.sessions : {}
  let clearedSessions = 0
  for (const [k, rawEntry] of Object.entries(sessions)) {
    if (!isPlainRecord(rawEntry) || rawEntry.groupId !== resolved.id) continue
    const copy = { ...rawEntry }
    delete copy.groupId
    commitSessionRecord(sessions, k, copy)
    clearedSessions += 1
  }
  nextDoc.sessions = sessions

  const order = readOrderMap(nextDoc)
  delete order[removedSectionId]
  nextDoc.order = order

  const sectionOrder = readSectionOrderMap(nextDoc)
  if (sectionOrder.custom) {
    const filtered = sectionOrder.custom.filter(id => id !== removedSectionId)
    if (filtered.length > 0) sectionOrder.custom = filtered
    else delete sectionOrder.custom
    if (Object.keys(sectionOrder).length > 0) nextDoc.sectionOrder = sectionOrder
    else delete nextDoc.sectionOrder
  }

  const collapsedSections = isPlainRecord(nextDoc.collapsedSections) ? { ...nextDoc.collapsedSections } : {}
  delete collapsedSections[removedSectionId]
  delete collapsedSections[`${removedSectionId}::__hidden__`]
  nextDoc.collapsedSections = collapsedSections

  let removedRules = 0
  if (nextDoc.sidebarRules !== undefined || nextDoc.sectionHideRules !== undefined) {
    const state = normalizeSidebarRulesState(nextDoc.sidebarRules, nextDoc.sectionHideRules)
    const remaining = state.rules.filter(rule => rule.scope !== removedSectionId)
    removedRules = state.rules.length - remaining.length
    delete nextDoc.sectionHideRules
    if (remaining.length === 0 && state.mode === 'blacklist') delete nextDoc.sidebarRules
    else nextDoc.sidebarRules = { mode: state.mode, rules: remaining }
  }

  return {
    nextDoc,
    deleted: { id: resolved.id, name: resolved.name, sectionId: removedSectionId },
    clearedSessions,
    removedRules,
  }
}

export function applyMoveSessionsToGroup(
  doc: Record<string, unknown>,
  selectors: readonly string[],
  options: {
    readonly groupSelector?: string
    readonly createGroup?: boolean
    readonly ungrouped?: boolean
    readonly overrideNative?: boolean
    readonly provider?: string
  },
): {
  readonly nextDoc: Record<string, unknown>
  readonly targetGroup?: OrgGroupRecord
  readonly createdGroup: boolean
  readonly movedKeys: string[]
} {
  if (selectors.length === 0) throw new Error('Specify at least one session identifier.')
  if (options.ungrouped && options.groupSelector) {
    throw new Error('Specify either --group or --ungrouped, not both.')
  }
  if (!options.ungrouped && !options.groupSelector) {
    throw new Error('Specify either --group <id|name> or --ungrouped.')
  }

  let workingDoc = cloneOrgDoc(doc)
  let targetGroup: OrgGroupRecord | undefined
  let createdGroup = false
  if (!options.ungrouped && options.groupSelector) {
    if (options.createGroup) {
      try {
        const existing = resolveGroupInDoc(workingDoc, options.groupSelector)
        targetGroup = { id: existing.id, name: existing.name, sectionId: `custom:${existing.id}` }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (!msg.includes('not found')) throw error
        const created = applyCreateGroup(workingDoc, options.groupSelector, { ifNotExists: true })
        workingDoc = created.nextDoc
        targetGroup = created.group
        createdGroup = created.created
      }
    } else {
      const existing = resolveGroupInDoc(workingDoc, options.groupSelector)
      targetGroup = { id: existing.id, name: existing.name, sectionId: `custom:${existing.id}` }
    }
  }

  const sessions = isPlainRecord(workingDoc.sessions) ? workingDoc.sessions : {}
  const order = readOrderMap(workingDoc)
  const movedKeys: string[] = []
  const nextBucket = targetGroup ? targetGroup.sectionId : CUSTOM_UNGROUPED_SECTION_ID

  for (const selector of selectors) {
    const { key, entry } = ensureSessionRecord(sessions, selector, options.provider)
    const prevGroupId = typeof entry.groupId === 'string' && entry.groupId ? entry.groupId : null
    const prevBucket = prevGroupId ? `custom:${prevGroupId}` : CUSTOM_UNGROUPED_SECTION_ID
    delete entry.groupId
    delete entry.unassignedGroup
    if (targetGroup) {
      entry.groupId = targetGroup.id
    } else if (options.overrideNative) {
      entry.unassignedGroup = true
    }
    commitSessionRecord(sessions, key, entry)
    if (prevBucket !== nextBucket) {
      removeFromOrder(order, prevBucket, key)
      prependToOrder(order, nextBucket, key)
    }
    movedKeys.push(key)
  }

  workingDoc.sessions = sessions
  workingDoc.order = order
  return { nextDoc: workingDoc, ...(targetGroup ? { targetGroup } : {}), createdGroup, movedKeys }
}

export function applySessionTags(
  doc: Record<string, unknown>,
  selectors: readonly string[],
  mode: 'add' | 'remove' | 'set',
  rawTags: readonly string[],
  explicitProvider?: string,
): {
  readonly nextDoc: Record<string, unknown>
  readonly updated: { readonly sessionKey: string; readonly tags: string[] }[]
} {
  if (selectors.length === 0) throw new Error('Specify at least one session identifier.')
  const cleanInput = normalizeTags(rawTags)
  if ((mode === 'add' || mode === 'remove') && cleanInput.length === 0) {
    throw new Error(`tag ${mode} requires at least one --tag value.`)
  }
  const nextDoc = cloneOrgDoc(doc)
  const sessions = isPlainRecord(nextDoc.sessions) ? nextDoc.sessions : {}
  const updated: { sessionKey: string; tags: string[] }[] = []

  for (const selector of selectors) {
    const { key, entry } = ensureSessionRecord(sessions, selector, explicitProvider)
    const current = Array.isArray(entry.tags)
      ? entry.tags.filter((item): item is string => typeof item === 'string')
      : []
    let nextTags: string[]
    if (mode === 'set') {
      nextTags = cleanInput
    } else if (mode === 'add') {
      nextTags = normalizeTags([...current, ...cleanInput])
    } else {
      const removeSet = new Set(cleanInput.map(tag => tag.toLocaleLowerCase()))
      nextTags = current.filter(tag => !removeSet.has(tag.trim().toLocaleLowerCase()))
    }
    if (nextTags.length > 0) entry.tags = nextTags
    else delete entry.tags
    commitSessionRecord(sessions, key, entry)
    updated.push({ sessionKey: key, tags: nextTags })
  }
  nextDoc.sessions = sessions
  return { nextDoc, updated }
}

export function applySessionPin(
  doc: Record<string, unknown>,
  selectors: readonly string[],
  pinned: boolean | undefined,
  explicitProvider?: string,
): { readonly nextDoc: Record<string, unknown>; readonly updatedKeys: string[] } {
  if (selectors.length === 0) throw new Error('Specify at least one session identifier.')
  const nextDoc = cloneOrgDoc(doc)
  const sessions = isPlainRecord(nextDoc.sessions) ? nextDoc.sessions : {}
  const order = readOrderMap(nextDoc)
  const updatedKeys: string[] = []

  for (const selector of selectors) {
    const { key, entry } = ensureSessionRecord(sessions, selector, explicitProvider)
    if (pinned === true) {
      entry.pinned = true
      prependToOrder(order, PINNED_SECTION_ID, key)
    } else {
      if (pinned === false) entry.pinned = false
      else delete entry.pinned
      removeFromOrder(order, PINNED_SECTION_ID, key)
    }
    commitSessionRecord(sessions, key, entry)
    updatedKeys.push(key)
  }
  nextDoc.sessions = sessions
  nextDoc.order = order
  return { nextDoc, updatedKeys }
}

export function applyProjectPin(
  doc: Record<string, unknown>,
  projectInput: string,
  pinned: boolean,
): { readonly nextDoc: Record<string, unknown>; readonly projectKey: string; readonly pinnedProjects: string[] } {
  const projectKey = normalizePinnedProjectKey(projectInput)
  if (!projectKey) throw new Error('Project identifier cannot be empty.')
  const nextDoc = cloneOrgDoc(doc)
  const current = Array.isArray(nextDoc.pinnedProjects)
    ? nextDoc.pinnedProjects.filter((item): item is string => typeof item === 'string')
    : []
  let next: string[]
  if (pinned) {
    next = [projectKey, ...current.filter(item => item !== projectKey)].slice(0, MAX_PINNED_PROJECTS)
  } else {
    next = current.filter(item => item !== projectKey)
  }
  if (next.length > 0) nextDoc.pinnedProjects = next
  else delete nextDoc.pinnedProjects
  return { nextDoc, projectKey, pinnedProjects: next }
}

export function applyRenameSession(
  doc: Record<string, unknown>,
  selectorInput: string,
  rawTitle: string | undefined,
  explicitProvider?: string,
): { readonly nextDoc: Record<string, unknown>; readonly sessionKey: string; readonly customTitle: string | null } {
  const nextDoc = cloneOrgDoc(doc)
  const sessions = isPlainRecord(nextDoc.sessions) ? nextDoc.sessions : {}
  const { key, entry } = ensureSessionRecord(sessions, selectorInput, explicitProvider)
  const clean = rawTitle === undefined ? '' : normalizeCustomTitle(rawTitle)
  if (clean) entry.customTitle = clean
  else delete entry.customTitle
  commitSessionRecord(sessions, key, entry)
  nextDoc.sessions = sessions
  return { nextDoc, sessionKey: key, customTitle: clean || null }
}

export function listAllTagsFromDoc(doc: Record<string, unknown>): { readonly tag: string; readonly count: number }[] {
  const sessions = isPlainRecord(doc.sessions) ? doc.sessions : {}
  const buckets = new Map<string, { tag: string; count: number }>()
  for (const raw of Object.values(sessions)) {
    if (!isPlainRecord(raw) || !Array.isArray(raw.tags)) continue
    const seenInSession = new Set<string>()
    for (const item of raw.tags) {
      if (typeof item !== 'string') continue
      const clean = item.trim()
      if (!clean) continue
      const lower = clean.toLocaleLowerCase()
      if (seenInSession.has(lower)) continue
      seenInSession.add(lower)
      const prev = buckets.get(lower)
      if (prev) prev.count += 1
      else buckets.set(lower, { tag: clean, count: 1 })
    }
  }
  return [...buckets.values()].sort((a, b) => a.tag.localeCompare(b.tag))
}

export function applySetSectionCollapsed(
  doc: Record<string, unknown>,
  sectionId: string,
  collapsed: boolean,
): { readonly nextDoc: Record<string, unknown>; readonly sectionId: string; readonly collapsed: boolean } {
  const cleanSectionId = sectionId.trim()
  if (!cleanSectionId) throw new Error('Section identifier cannot be empty.')
  const nextDoc = cloneOrgDoc(doc)
  if (
    cleanSectionId.startsWith('custom:')
    && cleanSectionId !== CUSTOM_UNGROUPED_SECTION_ID
    && !isHiddenSubgroupSectionId(cleanSectionId)
  ) {
    const groupId = cleanSectionId.slice('custom:'.length)
    const groups = readRawGroups(nextDoc)
    const idx = groups.findIndex(g => g.id === groupId)
    if (idx < 0) throw new Error(`Group "${groupId}" not found.`)
    groups[idx] = { ...groups[idx]!, collapsed }
    nextDoc.groups = groups
    return { nextDoc, sectionId: cleanSectionId, collapsed }
  }
  const defaultVal = isHiddenSubgroupSectionId(cleanSectionId) ? true : nextDoc.defaultCollapsed === true
  const collapsedSections = isPlainRecord(nextDoc.collapsedSections) ? { ...nextDoc.collapsedSections } : {}
  if (collapsed === defaultVal) delete collapsedSections[cleanSectionId]
  else collapsedSections[cleanSectionId] = collapsed
  nextDoc.collapsedSections = collapsedSections
  return { nextDoc, sectionId: cleanSectionId, collapsed }
}

export function applySetAllSectionsCollapsed(
  doc: Record<string, unknown>,
  collapsed: boolean,
): { readonly nextDoc: Record<string, unknown>; readonly collapsed: boolean; readonly updatedGroups: number } {
  const nextDoc = cloneOrgDoc(doc)
  const groups = readRawGroups(nextDoc).map(group => ({ ...group, collapsed }))
  nextDoc.groups = groups
  if (collapsed) nextDoc.defaultCollapsed = true
  else delete nextDoc.defaultCollapsed
  nextDoc.collapsedSections = {}
  return { nextDoc, collapsed, updatedGroups: groups.length }
}

export type ReorderDirection = 'up' | 'down' | 'top' | 'bottom'

function orderKeyMatchesRemoteId(candidateKey: string, remoteSessionId: string): boolean {
  if (candidateKey.endsWith(`::${remoteSessionId}`)) return true
  if (candidateKey.startsWith('[')) {
    try {
      const parsed = JSON.parse(candidateKey) as unknown
      return Array.isArray(parsed) && parsed.length === 2 && parsed[1] === remoteSessionId
    } catch {
      return false
    }
  }
  return false
}

function resolveOrderKey(
  sessions: Record<string, unknown>,
  existingList: readonly string[],
  selectorInput: string,
  explicitProvider?: string,
): string {
  const selector = parseSessionSelector(selectorInput, explicitProvider)
  if (selector.providerId) return selector.canonicalKey
  if (isPlainRecord(sessions[selector.canonicalKey]) || existingList.includes(selector.canonicalKey)) {
    return selector.canonicalKey
  }
  const matchedOrder = existingList.filter(k => orderKeyMatchesRemoteId(k, selector.remoteSessionId))
  if (matchedOrder.length === 1) return matchedOrder[0]!
  return resolveSessionRecordKey(sessions, selector).key
}

export function applyReorderSection(
  doc: Record<string, unknown>,
  sectionId: string,
  selectors: readonly string[],
  options: { readonly direction?: ReorderDirection; readonly replace?: boolean; readonly provider?: string } = {},
): { readonly nextDoc: Record<string, unknown>; readonly sectionId: string; readonly order: string[] } {
  const cleanSectionId = sectionId.trim()
  if (!cleanSectionId) throw new Error('Section identifier cannot be empty.')
  if (selectors.length === 0) throw new Error('Specify at least one session identifier.')
  const nextDoc = cloneOrgDoc(doc)
  const sessions = isPlainRecord(nextDoc.sessions) ? nextDoc.sessions : {}
  const orderMap = readOrderMap(nextDoc)
  const existing = [...(orderMap[cleanSectionId] ?? [])]

  let nextList: string[]
  if (options.direction) {
    if (selectors.length !== 1) {
      throw new Error(`Directional reorder (--${options.direction}) requires exactly one session identifier.`)
    }
    const targetKey = resolveOrderKey(sessions, existing, selectors[0]!, options.provider)
    nextList = [...existing]
    let idx = nextList.indexOf(targetKey)
    if (idx < 0) {
      nextList.push(targetKey)
      idx = nextList.length - 1
    }
    if (options.direction === 'up' && idx > 0) {
      ;[nextList[idx - 1], nextList[idx]] = [nextList[idx]!, nextList[idx - 1]!]
    } else if (options.direction === 'down' && idx < nextList.length - 1) {
      ;[nextList[idx + 1], nextList[idx]] = [nextList[idx]!, nextList[idx + 1]!]
    } else if (options.direction === 'top') {
      nextList.splice(idx, 1)
      nextList.unshift(targetKey)
    } else if (options.direction === 'bottom') {
      nextList.splice(idx, 1)
      nextList.push(targetKey)
    }
  } else {
    const resolvedKeys: string[] = []
    const seen = new Set<string>()
    for (const sel of selectors) {
      const k = resolveOrderKey(sessions, existing, sel, options.provider)
      if (seen.has(k)) continue
      seen.add(k)
      resolvedKeys.push(k)
    }
    nextList = options.replace
      ? resolvedKeys
      : [...resolvedKeys, ...existing.filter(k => !seen.has(k))]
  }

  if (nextList.length > 0) orderMap[cleanSectionId] = nextList
  else delete orderMap[cleanSectionId]
  nextDoc.order = orderMap
  return { nextDoc, sectionId: cleanSectionId, order: nextList }
}

export function applyReorderSections(
  doc: Record<string, unknown>,
  sectionIds: readonly string[],
  options: { readonly mode?: string; readonly direction?: ReorderDirection; readonly replace?: boolean } = {},
): { readonly nextDoc: Record<string, unknown>; readonly mode: GroupMode; readonly order: string[] } {
  const rawMode = options.mode !== undefined
    ? options.mode.trim()
    : (typeof doc.groupMode === 'string' && VALID_GROUP_MODES.has(doc.groupMode) ? doc.groupMode : 'custom')
  if (!VALID_GROUP_MODES.has(rawMode)) {
    throw new Error(`Invalid group mode "${rawMode}". Expected one of: ${GROUP_MODES.join(', ')}.`)
  }
  const mode = rawMode as GroupMode
  if (sectionIds.length === 0) throw new Error('Specify at least one section identifier.')
  const cleanedIds: string[] = []
  for (const raw of sectionIds) {
    const id = raw.trim()
    if (!id) throw new Error('Section identifier cannot be empty.')
    if (id === PINNED_SECTION_ID) {
      throw new Error(`Pinned section (${PINNED_SECTION_ID}) stays fixed at the top and cannot be reordered.`)
    }
    cleanedIds.push(id)
  }

  const nextDoc = cloneOrgDoc(doc)
  const sectionOrderMap = readSectionOrderMap(nextDoc)
  const existing = [...(sectionOrderMap[mode] ?? [])]

  let nextList: string[]
  if (options.direction) {
    if (cleanedIds.length !== 1) {
      throw new Error(`Directional reorder (--${options.direction}) requires exactly one section identifier.`)
    }
    const targetId = cleanedIds[0]!
    nextList = [...existing]
    let idx = nextList.indexOf(targetId)
    if (idx < 0) {
      nextList.push(targetId)
      idx = nextList.length - 1
    }
    if (options.direction === 'up' && idx > 0) {
      ;[nextList[idx - 1], nextList[idx]] = [nextList[idx]!, nextList[idx - 1]!]
    } else if (options.direction === 'down' && idx < nextList.length - 1) {
      ;[nextList[idx + 1], nextList[idx]] = [nextList[idx]!, nextList[idx + 1]!]
    } else if (options.direction === 'top') {
      nextList.splice(idx, 1)
      nextList.unshift(targetId)
    } else if (options.direction === 'bottom') {
      nextList.splice(idx, 1)
      nextList.push(targetId)
    }
  } else {
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const id of cleanedIds) {
      if (seen.has(id)) continue
      seen.add(id)
      deduped.push(id)
    }
    nextList = options.replace
      ? deduped
      : [...deduped, ...existing.filter(id => !seen.has(id))]
  }

  nextList = nextList.slice(0, MAX_SECTION_ORDER_ENTRIES)
  if (nextList.length > 0) sectionOrderMap[mode] = nextList
  else delete sectionOrderMap[mode]
  if (Object.keys(sectionOrderMap).length > 0) nextDoc.sectionOrder = sectionOrderMap
  else delete nextDoc.sectionOrder
  return { nextDoc, mode, order: nextList }
}

export function applyArchiveSessions(
  doc: Record<string, unknown>,
  selectors: readonly string[],
  options: {
    readonly provider?: string
    readonly hostId?: string
    readonly modelId?: string
    readonly cwd?: string
    readonly title?: string
  } = {},
): { readonly nextDoc: Record<string, unknown>; readonly archivedKeys: string[] } {
  if (selectors.length === 0) throw new Error('Specify at least one session identifier.')
  const nextDoc = cloneOrgDoc(doc)
  const sessions = isPlainRecord(nextDoc.sessions) ? nextDoc.sessions : {}
  const archivedSessions = isPlainRecord(nextDoc.archivedSessions) ? { ...nextDoc.archivedSessions } : {}
  const now = new Date().toISOString()
  const archivedKeys: string[] = []

  for (const selectorInput of selectors) {
    const selector = parseSessionSelector(selectorInput, options.provider)
    const existingSession = resolveSessionRecordKey(sessions, selector)
    const canonicalKey = existingSession.key
    const existingRef = isPlainRecord(existingSession.existing?.ref) ? existingSession.existing!.ref : undefined
    const providerId = typeof existingRef?.providerId === 'string' && existingRef.providerId
      ? existingRef.providerId
      : selector.providerId
    const remoteSessionId = typeof existingRef?.remoteSessionId === 'string' && existingRef.remoteSessionId
      ? existingRef.remoteSessionId
      : selector.remoteSessionId
    if (!providerId) {
      throw new Error(
        `Session "${selectorInput}" requires --provider <id>, '["<providerId>","<remoteSessionId>"]', or "<providerId>::<remoteSessionId>".`,
      )
    }
    const oldArchivedKey = legacySessionKey(providerId, remoteSessionId)
    const existingArchived = isPlainRecord(archivedSessions[canonicalKey])
      ? archivedSessions[canonicalKey]!
      : isPlainRecord(archivedSessions[oldArchivedKey])
      ? archivedSessions[oldArchivedKey]!
      : undefined
    if (existingArchived && archivedSessions[oldArchivedKey] && oldArchivedKey !== canonicalKey) {
      delete archivedSessions[oldArchivedKey]
    }
    if (!existingArchived && Object.keys(archivedSessions).length >= MAX_ARCHIVED_SESSIONS) {
      throw new Error(`Archived recovery list is full (${MAX_ARCHIVED_SESSIONS} sessions).`)
    }
    const existingModel = isPlainRecord(existingArchived?.model) ? existingArchived!.model : undefined
    const hostId = (options.hostId?.trim()
      || (typeof existingArchived?.hostId === 'string' ? existingArchived.hostId : '')
      || providerId).slice(0, 256)
    const modelId = (options.modelId?.trim()
      || (typeof existingModel?.modelId === 'string' ? existingModel.modelId : '')
      || 'unknown').slice(0, 256)
    const cwd = (options.cwd
      ?? (typeof existingArchived?.cwd === 'string' ? existingArchived.cwd : '')).slice(0, 4096)
    const title = (options.title?.trim()
      || (typeof existingSession.existing?.customTitle === 'string' ? existingSession.existing.customTitle : '')
      || (typeof existingArchived?.title === 'string' ? existingArchived.title : '')).slice(0, 512)

    archivedSessions[canonicalKey] = {
      ...(existingArchived ?? {}),
      ref: { providerId, remoteSessionId },
      hostId,
      model: { providerId, modelId },
      cwd,
      ...(title ? { title } : {}),
      archivedAt: now,
      status: 'archived',
      localOnly: true,
    }
    archivedKeys.push(canonicalKey)
  }

  nextDoc.archivedSessions = archivedSessions
  return { nextDoc, archivedKeys }
}

export function applyRestoreArchivedSessions(
  doc: Record<string, unknown>,
  selectors: readonly string[],
  explicitProvider?: string,
): { readonly nextDoc: Record<string, unknown>; readonly restoredKeys: string[]; readonly notFoundKeys: string[] } {
  if (selectors.length === 0) throw new Error('Specify at least one session identifier.')
  const nextDoc = cloneOrgDoc(doc)
  const archivedSessions = isPlainRecord(nextDoc.archivedSessions) ? { ...nextDoc.archivedSessions } : {}
  const restoredKeys: string[] = []
  const notFoundKeys: string[] = []

  for (const selectorInput of selectors) {
    const selector = parseSessionSelector(selectorInput, explicitProvider)
    if (isPlainRecord(archivedSessions[selector.canonicalKey])) {
      delete archivedSessions[selector.canonicalKey]
      restoredKeys.push(selector.canonicalKey)
      continue
    }
    if (selector.providerId) {
      const oldKey = legacySessionKey(selector.providerId, selector.remoteSessionId)
      if (isPlainRecord(archivedSessions[oldKey])) {
        delete archivedSessions[oldKey]
        restoredKeys.push(selector.canonicalKey)
        continue
      }
      const exactMatch = Object.entries(archivedSessions).find(([, raw]) => {
        if (!isPlainRecord(raw) || !isPlainRecord(raw.ref)) return false
        return raw.ref.providerId === selector.providerId && raw.ref.remoteSessionId === selector.remoteSessionId
      })
      if (exactMatch) {
        delete archivedSessions[exactMatch[0]]
        restoredKeys.push(selector.canonicalKey)
        continue
      }
    } else {
      const matches = Object.entries(archivedSessions).filter(([, raw]) => {
        if (!isPlainRecord(raw) || !isPlainRecord(raw.ref)) return false
        return raw.ref.remoteSessionId === selector.remoteSessionId
      })
      if (matches.length > 1) {
        throw new Error(
          `Multiple archived sessions match "${selector.remoteSessionId}". Specify '["<providerId>","<remoteSessionId>"]', "<providerId>::<remoteSessionId>", or --provider <id>.`,
        )
      }
      if (matches.length === 1) {
        const key = matches[0]![0]
        delete archivedSessions[key]
        restoredKeys.push(key)
        continue
      }
    }
    notFoundKeys.push(selector.canonicalKey)
  }

  if (Object.keys(archivedSessions).length > 0) nextDoc.archivedSessions = archivedSessions
  else delete nextDoc.archivedSessions
  return { nextDoc, restoredKeys, notFoundKeys }
}

export function listArchivedFromDoc(doc: Record<string, unknown>): {
  readonly sessionKey: string
  readonly title?: string
  readonly cwd: string
  readonly archivedAt: string
  readonly localOnly: boolean
  readonly status: string
}[] {
  const archivedSessions = isPlainRecord(doc.archivedSessions) ? doc.archivedSessions : {}
  const items = Object.entries(archivedSessions)
    .filter(([, raw]) => isPlainRecord(raw))
    .map(([sessionKey, raw]) => {
      const rec = raw as Record<string, unknown>
      return {
        sessionKey,
        ...(typeof rec.title === 'string' && rec.title ? { title: rec.title } : {}),
        cwd: typeof rec.cwd === 'string' ? rec.cwd : '',
        archivedAt: typeof rec.archivedAt === 'string' ? rec.archivedAt : '',
        localOnly: rec.localOnly === true,
        status: typeof rec.status === 'string' ? rec.status : 'archived',
      }
    })
  return items.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt))
}
