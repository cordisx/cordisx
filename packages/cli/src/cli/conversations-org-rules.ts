import { randomUUID } from 'node:crypto'

export const CONVERSATIONS_PLUGIN_ID = 'conversations'
export const CONVERSATIONS_DEFAULT_SOURCE = 'https://github.com/cordisx/plugin-conversations'
export const CONVERSATIONS_ORG_DOC_ID = 'conversations-org-v1'
export const PINNED_SECTION_ID = '__pinned__'
export const CUSTOM_UNGROUPED_SECTION_ID = 'custom:'
export const MAX_SECTION_HIDE_RULES = 30
export const MAX_SECTION_HIDE_RULE_PATTERN_LENGTH = 200
export const MAX_SECTION_HIDE_RULE_ID_LENGTH = 80
export const MAX_SECTION_HIDE_RULE_SECTIONS = 128

export type SectionHideRuleTarget = 'device' | 'title' | 'cwd' | 'runtime' | 'provider' | 'model'
export type SectionHideRuleMatch = 'contains' | 'prefix' | 'exact' | 'regex' | 'remote' | 'local'

export interface SectionHideRule {
  readonly id: string
  readonly enabled: boolean
  readonly target: SectionHideRuleTarget
  readonly match: SectionHideRuleMatch
  readonly pattern: string
}

export const SECTION_HIDE_RULE_TARGETS: readonly SectionHideRuleTarget[] = [
  'device',
  'title',
  'cwd',
  'runtime',
  'provider',
  'model',
]

export const SECTION_HIDE_RULE_MATCHES: readonly SectionHideRuleMatch[] = [
  'remote',
  'local',
  'contains',
  'prefix',
  'exact',
  'regex',
]

const VALID_TARGETS = new Set<string>(SECTION_HIDE_RULE_TARGETS)
const VALID_MATCHES = new Set<string>(SECTION_HIDE_RULE_MATCHES)
const DEVICE_ONLY_MATCHES = new Set<string>(['remote', 'local'])

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isDevicePresenceMatch(match: SectionHideRuleMatch): boolean {
  return DEVICE_ONLY_MATCHES.has(match)
}

export function validateSectionHideRule(
  rule: Pick<SectionHideRule, 'target' | 'match' | 'pattern'>,
): { readonly valid: true } | { readonly valid: false; readonly reason: string } {
  if (!VALID_TARGETS.has(rule.target)) {
    return {
      valid: false,
      reason: `Invalid target "${rule.target}". Expected one of: ${SECTION_HIDE_RULE_TARGETS.join(', ')}`,
    }
  }
  if (!VALID_MATCHES.has(rule.match)) {
    return {
      valid: false,
      reason: `Invalid match "${rule.match}". Expected one of: ${SECTION_HIDE_RULE_MATCHES.join(', ')}`,
    }
  }
  if (DEVICE_ONLY_MATCHES.has(rule.match)) {
    return rule.target === 'device'
      ? { valid: true }
      : { valid: false, reason: `Match "${rule.match}" is only valid when --target is "device".` }
  }
  const trimmed = rule.pattern.trim()
  if (!trimmed) {
    return { valid: false, reason: `Pattern is required for match "${rule.match}".` }
  }
  if (trimmed.length > MAX_SECTION_HIDE_RULE_PATTERN_LENGTH) {
    return { valid: false, reason: `Pattern must be at most ${MAX_SECTION_HIDE_RULE_PATTERN_LENGTH} characters.` }
  }
  if (rule.match === 'regex') {
    try {
      new RegExp(trimmed, 'iu')
    } catch (error) {
      return {
        valid: false,
        reason: `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }
  return { valid: true }
}

export function normalizeSectionHideRule(raw: unknown): SectionHideRule | undefined {
  if (!isPlainRecord(raw)) return undefined
  if (typeof raw.id !== 'string' || !raw.id.trim()) return undefined
  if (typeof raw.enabled !== 'boolean') return undefined
  if (typeof raw.target !== 'string' || !VALID_TARGETS.has(raw.target)) return undefined
  if (typeof raw.match !== 'string' || !VALID_MATCHES.has(raw.match)) return undefined
  const target = raw.target as SectionHideRuleTarget
  const match = raw.match as SectionHideRuleMatch
  if (DEVICE_ONLY_MATCHES.has(match) && target !== 'device') return undefined
  const pattern = typeof raw.pattern === 'string'
    ? (DEVICE_ONLY_MATCHES.has(match) ? '' : raw.pattern.trim().slice(0, MAX_SECTION_HIDE_RULE_PATTERN_LENGTH))
    : ''
  if (!DEVICE_ONLY_MATCHES.has(match) && !pattern) return undefined
  return {
    id: raw.id.trim().slice(0, MAX_SECTION_HIDE_RULE_ID_LENGTH),
    enabled: raw.enabled,
    target,
    match,
    pattern,
  }
}

export function normalizeSectionHideRules(raw: unknown): SectionHideRule[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: SectionHideRule[] = []
  for (const item of raw) {
    const rule = normalizeSectionHideRule(item)
    if (!rule || seen.has(rule.id)) continue
    seen.add(rule.id)
    out.push(rule)
    if (out.length >= MAX_SECTION_HIDE_RULES) break
  }
  return out
}

export function normalizeSectionHideRulesMap(raw: unknown): Record<string, SectionHideRule[]> {
  if (!isPlainRecord(raw)) return {}
  const out: Record<string, SectionHideRule[]> = {}
  let count = 0
  for (const [sectionId, list] of Object.entries(raw)) {
    const cleanId = sectionId.trim()
    if (!cleanId || cleanId.length > 512) continue
    const rules = normalizeSectionHideRules(list)
    if (rules.length === 0) continue
    out[cleanId] = rules
    count += 1
    if (count >= MAX_SECTION_HIDE_RULE_SECTIONS) break
  }
  return out
}

export function defaultOrganizationDocValue(): Record<string, unknown> {
  return {
    groupMode: 'custom',
    listCollapsed: false,
    groups: [],
    sessions: {},
    order: {},
    collapsedSections: {},
  }
}

export function cloneOrgDoc(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value)) return defaultOrganizationDocValue()
  return structuredClone(value) as Record<string, unknown>
}

export function canonicalSessionKey(providerId: string, remoteSessionId: string): string {
  return `${providerId}::${remoteSessionId}`
}

export function parseSessionSelector(
  selector: string,
  explicitProvider?: string,
): { readonly canonicalKey: string; readonly providerId?: string; readonly remoteSessionId: string } {
  const trimmed = selector.trim()
  if (!trimmed) throw new Error('Session identifier cannot be empty.')
  const sep = trimmed.indexOf('::')
  if (sep > 0 && sep < trimmed.length - 2) {
    const providerId = trimmed.slice(0, sep)
    const remoteSessionId = trimmed.slice(sep + 2)
    return {
      canonicalKey: canonicalSessionKey(providerId, remoteSessionId),
      providerId,
      remoteSessionId,
    }
  }
  if (explicitProvider && explicitProvider.trim()) {
    const providerId = explicitProvider.trim()
    return {
      canonicalKey: canonicalSessionKey(providerId, trimmed),
      providerId,
      remoteSessionId: trimmed,
    }
  }
  return {
    canonicalKey: trimmed,
    remoteSessionId: trimmed,
  }
}

function resolveSessionRecordKey(
  sessions: Record<string, unknown>,
  selector: ReturnType<typeof parseSessionSelector>,
): { readonly key: string; readonly existing?: Record<string, unknown> } {
  if (isPlainRecord(sessions[selector.canonicalKey])) {
    return { key: selector.canonicalKey, existing: sessions[selector.canonicalKey] as Record<string, unknown> }
  }
  if (selector.providerId) {
    return { key: selector.canonicalKey }
  }
  const matches: [string, Record<string, unknown>][] = []
  for (const [k, v] of Object.entries(sessions)) {
    if (!isPlainRecord(v) || !isPlainRecord(v.ref)) continue
    if (v.ref.remoteSessionId === selector.remoteSessionId) {
      matches.push([k, v])
    }
  }
  if (matches.length === 1) return { key: matches[0]![0], existing: matches[0]![1] }
  if (matches.length > 1) {
    throw new Error(
      `Multiple sessions match "${selector.remoteSessionId}". Specify "<providerId>::<remoteSessionId>" or --provider <id>.`,
    )
  }
  throw new Error(
    `Session "${selector.remoteSessionId}" not found in conversations-org-v1. Specify "<providerId>::<remoteSessionId>" or --provider <id>.`,
  )
}

function hasKnownSessionFields(entry: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(entry)) {
    if (k === 'ref') continue
    if (v !== undefined) return true
  }
  return false
}

export function applySessionHiddenFlag(
  doc: Record<string, unknown>,
  selectorInput: string,
  hidden: boolean | undefined,
  explicitProvider?: string,
): { readonly nextDoc: Record<string, unknown>; readonly sessionKey: string; readonly changed: boolean } {
  const nextDoc = cloneOrgDoc(doc)
  const sessions = isPlainRecord(nextDoc.sessions) ? nextDoc.sessions : {}
  const selector = parseSessionSelector(selectorInput, explicitProvider)
  const resolved = resolveSessionRecordKey(sessions, selector)
  const existing: Record<string, unknown> = resolved.existing ? { ...resolved.existing } : {
    ref: {
      providerId: selector.providerId!,
      remoteSessionId: selector.remoteSessionId,
    },
  }
  const prev = typeof existing.hidden === 'boolean' ? existing.hidden : undefined
  if (prev === hidden) {
    return { nextDoc, sessionKey: resolved.key, changed: false }
  }
  if (hidden === undefined) {
    delete existing.hidden
    if (hasKnownSessionFields(existing)) sessions[resolved.key] = existing
    else delete sessions[resolved.key]
  } else {
    existing.hidden = hidden
    sessions[resolved.key] = existing
  }
  nextDoc.sessions = sessions
  return { nextDoc, sessionKey: resolved.key, changed: true }
}

export function applyUnhideAll(
  doc: Record<string, unknown>,
  options: { readonly sectionId?: string; readonly all?: boolean },
): { readonly nextDoc: Record<string, unknown>; readonly clearedCount: number } {
  const nextDoc = cloneOrgDoc(doc)
  const sessions = isPlainRecord(nextDoc.sessions) ? nextDoc.sessions : {}
  let clearedCount = 0
  const groupPrefix = options.sectionId?.startsWith('custom:') && options.sectionId !== CUSTOM_UNGROUPED_SECTION_ID
    ? options.sectionId.slice('custom:'.length)
    : undefined

  for (const [k, rawEntry] of Object.entries(sessions)) {
    if (!isPlainRecord(rawEntry) || rawEntry.hidden !== true) continue
    const matchesScope = options.all === true
      || (options.sectionId === PINNED_SECTION_ID && rawEntry.pinned === true)
      || (groupPrefix !== undefined && rawEntry.groupId === groupPrefix)
      || (options.sectionId === CUSTOM_UNGROUPED_SECTION_ID && !rawEntry.groupId && rawEntry.pinned !== true)
    if (!matchesScope) continue
    const copy = { ...rawEntry }
    delete copy.hidden
    if (hasKnownSessionFields(copy)) sessions[k] = copy
    else delete sessions[k]
    clearedCount += 1
  }
  nextDoc.sessions = sessions
  return { nextDoc, clearedCount }
}

export function applyAddSectionHideRule(
  doc: Record<string, unknown>,
  sectionId: string,
  input: {
    readonly id?: string
    readonly enabled: boolean
    readonly target: SectionHideRuleTarget
    readonly match: SectionHideRuleMatch
    readonly pattern: string
  },
): { readonly nextDoc: Record<string, unknown>; readonly rule: SectionHideRule; readonly replacedExisting: boolean } {
  const cleanSection = sectionId.trim()
  if (!cleanSection) throw new Error('--section cannot be empty.')
  const validation = validateSectionHideRule(input)
  if (!validation.valid) throw new Error(validation.reason)
  const cleanPattern = isDevicePresenceMatch(input.match) ? '' : input.pattern.trim()

  const nextDoc = cloneOrgDoc(doc)
  const map = normalizeSectionHideRulesMap(nextDoc.sectionHideRules)
  const current = map[cleanSection] ?? []
  const dupIdx = current.findIndex(
    rule =>
      rule.target === input.target
      && rule.match === input.match
      && rule.pattern.toLowerCase() === cleanPattern.toLowerCase(),
  )
  let nextRules: SectionHideRule[]
  let savedRule: SectionHideRule
  let replacedExisting = false
  if (dupIdx >= 0) {
    replacedExisting = true
    savedRule = { ...current[dupIdx]!, enabled: input.enabled }
    nextRules = current.map((rule, idx) => (idx === dupIdx ? savedRule : rule))
  } else {
    if (current.length >= MAX_SECTION_HIDE_RULES) {
      throw new Error(`Section "${cleanSection}" already has the maximum of ${MAX_SECTION_HIDE_RULES} hide rules.`)
    }
    savedRule = {
      id: (input.id?.trim() || randomUUID()).slice(0, MAX_SECTION_HIDE_RULE_ID_LENGTH),
      enabled: input.enabled,
      target: input.target,
      match: input.match,
      pattern: cleanPattern,
    }
    nextRules = [...current, savedRule]
  }
  map[cleanSection] = nextRules
  nextDoc.sectionHideRules = map
  return { nextDoc, rule: savedRule, replacedExisting }
}

export function applySetSectionHideRuleEnabled(
  doc: Record<string, unknown>,
  sectionId: string,
  ruleId: string,
  enabled: boolean,
): { readonly nextDoc: Record<string, unknown>; readonly rule: SectionHideRule } {
  const cleanSection = sectionId.trim()
  const nextDoc = cloneOrgDoc(doc)
  const map = normalizeSectionHideRulesMap(nextDoc.sectionHideRules)
  const current = map[cleanSection] ?? []
  const idx = current.findIndex(rule => rule.id === ruleId)
  if (idx < 0) throw new Error(`Hide rule "${ruleId}" not found in section "${cleanSection}".`)
  const updated: SectionHideRule = { ...current[idx]!, enabled }
  map[cleanSection] = current.map((rule, i) => (i === idx ? updated : rule))
  nextDoc.sectionHideRules = map
  return { nextDoc, rule: updated }
}

export function applyRemoveSectionHideRule(
  doc: Record<string, unknown>,
  sectionId: string,
  ruleId: string,
): { readonly nextDoc: Record<string, unknown>; readonly removed: boolean } {
  const cleanSection = sectionId.trim()
  const nextDoc = cloneOrgDoc(doc)
  const map = normalizeSectionHideRulesMap(nextDoc.sectionHideRules)
  const current = map[cleanSection] ?? []
  const filtered = current.filter(rule => rule.id !== ruleId)
  if (filtered.length === current.length) return { nextDoc, removed: false }
  if (filtered.length > 0) map[cleanSection] = filtered
  else delete map[cleanSection]
  if (Object.keys(map).length > 0) nextDoc.sectionHideRules = map
  else delete nextDoc.sectionHideRules
  return { nextDoc, removed: true }
}

export function applyClearSectionHideRules(
  doc: Record<string, unknown>,
  sectionId: string,
): { readonly nextDoc: Record<string, unknown>; readonly removedCount: number } {
  const cleanSection = sectionId.trim()
  const nextDoc = cloneOrgDoc(doc)
  const map = normalizeSectionHideRulesMap(nextDoc.sectionHideRules)
  const removedCount = map[cleanSection]?.length ?? 0
  if (removedCount === 0) return { nextDoc, removedCount: 0 }
  delete map[cleanSection]
  if (Object.keys(map).length > 0) nextDoc.sectionHideRules = map
  else delete nextDoc.sectionHideRules
  return { nextDoc, removedCount }
}

export function summarizeConversationsOrg(doc: Record<string, unknown>) {
  const rulesBySection = normalizeSectionHideRulesMap(doc.sectionHideRules)
  const groups = Array.isArray(doc.groups)
    ? doc.groups.filter(isPlainRecord).map(g => ({
      id: typeof g.id === 'string' ? g.id : '',
      name: typeof g.name === 'string' ? g.name : '',
      sectionId: typeof g.id === 'string' ? `custom:${g.id}` : '',
    })).filter(g => g.id && g.name)
    : []
  const sessions = isPlainRecord(doc.sessions) ? doc.sessions : {}
  const manuallyHidden: string[] = []
  const manuallyShown: string[] = []
  for (const [k, raw] of Object.entries(sessions)) {
    if (!isPlainRecord(raw)) continue
    if (raw.hidden === true) manuallyHidden.push(k)
    else if (raw.hidden === false) manuallyShown.push(k)
  }
  const totalRules = Object.values(rulesBySection).reduce((sum, list) => sum + list.length, 0)
  return {
    groupMode: typeof doc.groupMode === 'string' ? doc.groupMode : 'custom',
    groups,
    manuallyHiddenCount: manuallyHidden.length,
    manuallyHidden,
    manuallyShownCount: manuallyShown.length,
    manuallyShown,
    ruleSectionCount: Object.keys(rulesBySection).length,
    totalRules,
    sectionHideRules: rulesBySection,
  }
}
