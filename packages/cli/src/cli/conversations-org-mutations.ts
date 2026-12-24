import { randomUUID } from 'node:crypto'
import {
  cloneOrgDoc,
  CUSTOM_UNGROUPED_SECTION_ID,
  hasKnownSessionFields,
  isPlainRecord,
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
