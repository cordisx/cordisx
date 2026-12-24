import { randomUUID } from 'node:crypto'

export const CONVERSATIONS_PLUGIN_ID = 'conversations'
export const CONVERSATIONS_DEFAULT_SOURCE = 'https://github.com/cordisx/plugin-conversations'
export const CONVERSATIONS_ORG_DOC_ID = 'conversations-org-v1'
export const GLOBAL_RULES_SCOPE = '__global__'
export const HIDDEN_SUBGROUP_SUFFIX = '::__hidden__'
export const PINNED_SECTION_ID = '__pinned__'
export const CUSTOM_UNGROUPED_SECTION_ID = 'custom:'
export const MAX_SIDEBAR_RULES = 100
export const MAX_SIDEBAR_RULE_PATTERN_LENGTH = 200
export const MAX_SIDEBAR_RULE_ID_LENGTH = 80
export const MAX_SIDEBAR_RULE_SCOPE_LENGTH = 512
export const MAX_ACTIVITY_RULE_DAYS = 3650

export type SidebarRuleMode = 'blacklist' | 'whitelist'
export type SidebarRuleTarget = 'group' | 'device' | 'title' | 'cwd' | 'runtime' | 'provider' | 'model' | 'activity'
export type ActivityRuleMatch = 'within_days' | 'older_than_days'
export type SidebarRuleMatch =
  | 'contains'
  | 'prefix'
  | 'exact'
  | 'regex'
  | 'remote'
  | 'local'
  | ActivityRuleMatch
export type SidebarRuleAction = 'subgroup' | 'hide' | 'only'

export interface SidebarRule {
  readonly id: string
  readonly enabled: boolean
  readonly scope: string
  readonly target: SidebarRuleTarget
  readonly match: SidebarRuleMatch
  readonly pattern: string
  readonly action: SidebarRuleAction
}

export interface SidebarRulesState {
  readonly mode: SidebarRuleMode
  readonly rules: SidebarRule[]
}

export const SIDEBAR_RULE_MODES: readonly SidebarRuleMode[] = ['blacklist', 'whitelist']
export const SIDEBAR_RULE_TARGETS: readonly SidebarRuleTarget[] = [
  'group',
  'device',
  'title',
  'cwd',
  'runtime',
  'provider',
  'model',
  'activity',
]
export const SIDEBAR_RULE_MATCHES: readonly SidebarRuleMatch[] = [
  'remote',
  'local',
  'within_days',
  'older_than_days',
  'contains',
  'prefix',
  'exact',
  'regex',
]
export const SIDEBAR_RULE_ACTIONS: readonly SidebarRuleAction[] = ['subgroup', 'hide', 'only']

const VALID_MODES = new Set<string>(SIDEBAR_RULE_MODES)
const VALID_TARGETS = new Set<string>(SIDEBAR_RULE_TARGETS)
const VALID_MATCHES = new Set<string>(SIDEBAR_RULE_MATCHES)
const VALID_ACTIONS = new Set<string>(SIDEBAR_RULE_ACTIONS)
const DEVICE_ONLY_MATCHES = new Set<string>(['remote', 'local'])
const ACTIVITY_ONLY_MATCHES = new Set<string>(['within_days', 'older_than_days'])
const NON_HIDEABLE_GROUP_NAMES = new Set<string>([
  '置顶',
  'pinned',
  '__pinned__',
  '项目',
  'project',
  '__projects_root__',
  '最近',
  'recent',
  '未分组',
  'no group',
  'custom:',
  '无标签',
  'untagged',
  'tag:',
  '其他项目',
  'other project',
  'project:',
  '其他运行时',
  'other runtime',
  'runtime:',
  '其他模型',
  'other model',
  '已隐藏',
  'hidden',
])

export function isHiddenSubgroupSectionId(sectionId: string): boolean {
  return sectionId.endsWith(HIDDEN_SUBGROUP_SUFFIX) && sectionId.length > HIDDEN_SUBGROUP_SUFFIX.length
}

export function isNonHideableGroupName(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed) return false
  return isHiddenSubgroupSectionId(trimmed) || NON_HIDEABLE_GROUP_NAMES.has(trimmed.toLowerCase())
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isDevicePresenceMatch(match: SidebarRuleMatch): boolean {
  return DEVICE_ONLY_MATCHES.has(match)
}

export function isActivityRuleMatch(match: SidebarRuleMatch): match is ActivityRuleMatch {
  return ACTIVITY_ONLY_MATCHES.has(match)
}

export function parseActivityRuleDays(pattern: string): number | undefined {
  const trimmed = pattern.trim()
  if (!/^[1-9]\d*$/u.test(trimmed)) return undefined
  const days = Number(trimmed)
  if (!Number.isSafeInteger(days) || days < 1 || days > MAX_ACTIVITY_RULE_DAYS) return undefined
  return days
}

export function validateSidebarRule(
  rule: Pick<SidebarRule, 'scope' | 'target' | 'match' | 'pattern' | 'action'>,
): { readonly valid: true } | { readonly valid: false; readonly reason: string } {
  const cleanScope = rule.scope.trim()
  if (!cleanScope) return { valid: false, reason: 'Rule scope cannot be empty.' }
  if (isHiddenSubgroupSectionId(cleanScope)) {
    return { valid: false, reason: 'Hidden subgroup scopes cannot have sidebar rules.' }
  }
  if (!VALID_TARGETS.has(rule.target)) {
    return {
      valid: false,
      reason: `Invalid target "${rule.target}". Expected one of: ${SIDEBAR_RULE_TARGETS.join(', ')}`,
    }
  }
  if (!VALID_MATCHES.has(rule.match)) {
    return {
      valid: false,
      reason: `Invalid match "${rule.match}". Expected one of: ${SIDEBAR_RULE_MATCHES.join(', ')}`,
    }
  }
  if (!VALID_ACTIONS.has(rule.action)) {
    return {
      valid: false,
      reason: `Invalid action "${rule.action}". Expected one of: ${SIDEBAR_RULE_ACTIONS.join(', ')}`,
    }
  }
  if (rule.target === 'group') {
    if (cleanScope !== GLOBAL_RULES_SCOPE) {
      return { valid: false, reason: 'Target "group" is only valid with --global scope.' }
    }
    if (rule.action === 'subgroup') {
      return { valid: false, reason: 'Action "subgroup" is not valid for target "group". Use "hide" or "only".' }
    }
    if (rule.match === 'exact' && isNonHideableGroupName(rule.pattern)) {
      return {
        valid: false,
        reason: 'Built-in default groups (Pinned/Project/Recent) and the Hidden subgroup cannot be hidden.',
      }
    }
  }
  if (rule.target === 'activity') {
    if (!ACTIVITY_ONLY_MATCHES.has(rule.match)) {
      return {
        valid: false,
        reason: `Target "activity" requires --match "within_days" or "older_than_days" (got "${rule.match}").`,
      }
    }
    if (parseActivityRuleDays(rule.pattern) === undefined) {
      return {
        valid: false,
        reason: `Activity rule pattern must be a whole number of days from 1 to ${MAX_ACTIVITY_RULE_DAYS}.`,
      }
    }
    return { valid: true }
  }
  if (ACTIVITY_ONLY_MATCHES.has(rule.match)) {
    return { valid: false, reason: `Match "${rule.match}" is only valid when --target is "activity".` }
  }
  if (DEVICE_ONLY_MATCHES.has(rule.match)) {
    return rule.target === 'device'
      ? { valid: true }
      : { valid: false, reason: `Match "${rule.match}" is only valid when --target is "device".` }
  }
  const trimmed = rule.pattern.trim()
  if (!trimmed) return { valid: false, reason: `Pattern is required for match "${rule.match}".` }
  if (trimmed.length > MAX_SIDEBAR_RULE_PATTERN_LENGTH) {
    return { valid: false, reason: `Pattern must be at most ${MAX_SIDEBAR_RULE_PATTERN_LENGTH} characters.` }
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

export function normalizeSidebarRule(raw: unknown): SidebarRule | undefined {
  if (!isPlainRecord(raw)) return undefined
  if (typeof raw.id !== 'string' || !raw.id.trim()) return undefined
  if (typeof raw.enabled !== 'boolean') return undefined
  if (typeof raw.scope !== 'string' || !raw.scope.trim()) return undefined
  if (typeof raw.target !== 'string' || !VALID_TARGETS.has(raw.target)) return undefined
  if (typeof raw.match !== 'string' || !VALID_MATCHES.has(raw.match)) return undefined
  const scope = raw.scope.trim().slice(0, MAX_SIDEBAR_RULE_SCOPE_LENGTH)
  const target = raw.target as SidebarRuleTarget
  const match = raw.match as SidebarRuleMatch
  const action = typeof raw.action === 'string' && VALID_ACTIONS.has(raw.action)
    ? (raw.action as SidebarRuleAction)
    : (target === 'group' ? 'hide' : 'subgroup')
  if (isHiddenSubgroupSectionId(scope)) return undefined
  if (target === 'group' && (scope !== GLOBAL_RULES_SCOPE || action === 'subgroup')) return undefined
  if (target === 'activity' && !ACTIVITY_ONLY_MATCHES.has(match)) return undefined
  if (ACTIVITY_ONLY_MATCHES.has(match) && target !== 'activity') return undefined
  if (DEVICE_ONLY_MATCHES.has(match) && target !== 'device') return undefined
  let pattern = typeof raw.pattern === 'string'
    ? (DEVICE_ONLY_MATCHES.has(match) ? '' : raw.pattern.trim().slice(0, MAX_SIDEBAR_RULE_PATTERN_LENGTH))
    : ''
  if (!DEVICE_ONLY_MATCHES.has(match) && !pattern) return undefined
  if (target === 'activity') {
    const days = parseActivityRuleDays(pattern)
    if (days === undefined) return undefined
    pattern = String(days)
  }
  if (target === 'group' && match === 'exact' && isNonHideableGroupName(pattern)) return undefined
  return {
    id: raw.id.trim().slice(0, MAX_SIDEBAR_RULE_ID_LENGTH),
    enabled: raw.enabled,
    scope,
    target,
    match,
    pattern,
    action,
  }
}

export function normalizeSidebarRulesState(
  rawSidebarRules: unknown,
  legacySectionHideRules?: unknown,
): SidebarRulesState {
  let mode: SidebarRuleMode = 'blacklist'
  const rules: SidebarRule[] = []
  const seen = new Set<string>()
  const pushRule = (candidate: SidebarRule | undefined) => {
    if (!candidate || seen.has(candidate.id) || rules.length >= MAX_SIDEBAR_RULES) return
    seen.add(candidate.id)
    rules.push(candidate)
  }
  if (isPlainRecord(rawSidebarRules)) {
    if (typeof rawSidebarRules.mode === 'string' && VALID_MODES.has(rawSidebarRules.mode)) {
      mode = rawSidebarRules.mode as SidebarRuleMode
    }
    if (Array.isArray(rawSidebarRules.rules)) {
      for (const item of rawSidebarRules.rules) pushRule(normalizeSidebarRule(item))
    }
  }
  if (isPlainRecord(legacySectionHideRules)) {
    for (const [sectionId, list] of Object.entries(legacySectionHideRules)) {
      const cleanScope = sectionId.trim()
      if (!cleanScope || !Array.isArray(list)) continue
      for (const item of list) {
        if (!isPlainRecord(item)) continue
        pushRule(normalizeSidebarRule({ ...item, scope: cleanScope, action: 'subgroup' }))
      }
    }
  }
  return { mode, rules }
}

function writeSidebarRulesToDoc(doc: Record<string, unknown>, state: SidebarRulesState): void {
  delete doc.sectionHideRules
  if (state.rules.length === 0 && state.mode === 'blacklist') {
    delete doc.sidebarRules
  } else {
    doc.sidebarRules = { mode: state.mode, rules: state.rules }
  }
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
  return JSON.stringify([providerId, remoteSessionId])
}

export function legacySessionKey(providerId: string, remoteSessionId: string): string {
  return `${providerId}::${remoteSessionId}`
}

export function parseSessionSelector(
  selector: string,
  explicitProvider?: string,
): { readonly canonicalKey: string; readonly providerId?: string; readonly remoteSessionId: string } {
  const trimmed = selector.trim()
  if (!trimmed) throw new Error('Session identifier cannot be empty.')
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (
        Array.isArray(parsed)
        && parsed.length === 2
        && typeof parsed[0] === 'string'
        && typeof parsed[1] === 'string'
        && parsed[0].trim()
        && parsed[1].trim()
      ) {
        const providerId = parsed[0]
        const remoteSessionId = parsed[1]
        return { canonicalKey: canonicalSessionKey(providerId, remoteSessionId), providerId, remoteSessionId }
      }
    } catch {
      // Fall through to shorthand/bare selector handling.
    }
  }
  const sep = trimmed.indexOf('::')
  if (sep > 0 && sep < trimmed.length - 2) {
    const providerId = trimmed.slice(0, sep)
    const remoteSessionId = trimmed.slice(sep + 2)
    return { canonicalKey: canonicalSessionKey(providerId, remoteSessionId), providerId, remoteSessionId }
  }
  if (explicitProvider && explicitProvider.trim()) {
    const providerId = explicitProvider.trim()
    return { canonicalKey: canonicalSessionKey(providerId, trimmed), providerId, remoteSessionId: trimmed }
  }
  return { canonicalKey: trimmed, remoteSessionId: trimmed }
}

export function resolveSessionRecordKey(
  sessions: Record<string, unknown>,
  selector: ReturnType<typeof parseSessionSelector>,
): { readonly key: string; readonly existing?: Record<string, unknown>; readonly legacyKey?: string } {
  if (isPlainRecord(sessions[selector.canonicalKey])) {
    return { key: selector.canonicalKey, existing: sessions[selector.canonicalKey] as Record<string, unknown> }
  }
  if (selector.providerId) {
    const oldKey = legacySessionKey(selector.providerId, selector.remoteSessionId)
    if (isPlainRecord(sessions[oldKey])) {
      return { key: selector.canonicalKey, existing: sessions[oldKey] as Record<string, unknown>, legacyKey: oldKey }
    }
    for (const [k, v] of Object.entries(sessions)) {
      if (!isPlainRecord(v) || !isPlainRecord(v.ref)) continue
      if (v.ref.providerId === selector.providerId && v.ref.remoteSessionId === selector.remoteSessionId) {
        return { key: selector.canonicalKey, existing: v, ...(k !== selector.canonicalKey ? { legacyKey: k } : {}) }
      }
    }
    return { key: selector.canonicalKey }
  }
  const matches: [string, Record<string, unknown>][] = []
  for (const [k, v] of Object.entries(sessions)) {
    if (!isPlainRecord(v) || !isPlainRecord(v.ref)) continue
    if (v.ref.remoteSessionId === selector.remoteSessionId) matches.push([k, v])
  }
  if (matches.length === 1) {
    const [foundKey, foundEntry] = matches[0]!
    const ref = isPlainRecord(foundEntry.ref) ? foundEntry.ref : undefined
    const canonical = typeof ref?.providerId === 'string' && ref.providerId
      ? canonicalSessionKey(ref.providerId, selector.remoteSessionId)
      : foundKey
    return { key: canonical, existing: foundEntry, ...(foundKey !== canonical ? { legacyKey: foundKey } : {}) }
  }
  if (matches.length > 1) {
    throw new Error(
      `Multiple sessions match "${selector.remoteSessionId}". Specify '["<providerId>","<remoteSessionId>"]', "<providerId>::<remoteSessionId>", or --provider <id>.`,
    )
  }
  throw new Error(
    `Session "${selector.remoteSessionId}" not found in conversations-org-v1. Specify '["<providerId>","<remoteSessionId>"]', "<providerId>::<remoteSessionId>", or --provider <id>.`,
  )
}

export function hasKnownSessionFields(entry: Record<string, unknown>): boolean {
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
  const existing: Record<string, unknown> = resolved.existing
    ? { ...resolved.existing }
    : { ref: { providerId: selector.providerId!, remoteSessionId: selector.remoteSessionId } }
  const prev = typeof existing.hidden === 'boolean' ? existing.hidden : undefined
  if (prev === hidden && !resolved.legacyKey) return { nextDoc, sessionKey: resolved.key, changed: false }
  if (resolved.legacyKey) delete sessions[resolved.legacyKey]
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

export function applySetRulesMode(
  doc: Record<string, unknown>,
  mode: SidebarRuleMode,
): { readonly nextDoc: Record<string, unknown>; readonly mode: SidebarRuleMode; readonly updatedFilterRules: number } {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ${SIDEBAR_RULE_MODES.join(', ')}`)
  }
  const nextDoc = cloneOrgDoc(doc)
  const state = normalizeSidebarRulesState(nextDoc.sidebarRules, nextDoc.sectionHideRules)
  const nextAction: SidebarRuleAction = mode === 'whitelist' ? 'only' : 'hide'
  let updatedFilterRules = 0
  const rules = state.rules.map(rule => {
    if (
      rule.scope === GLOBAL_RULES_SCOPE && rule.target !== 'activity'
      && (rule.action === 'hide' || rule.action === 'only')
      && rule.action !== nextAction
    ) {
      updatedFilterRules += 1
      return { ...rule, action: nextAction }
    }
    return rule
  })
  writeSidebarRulesToDoc(nextDoc, { mode, rules })
  return { nextDoc, mode, updatedFilterRules }
}

export function applyToggleGroupRule(
  doc: Record<string, unknown>,
  groupLabel: string,
): {
  readonly nextDoc: Record<string, unknown>
  readonly mode: SidebarRuleMode
  readonly action: 'added' | 'removed' | 'enabled'
  readonly rule?: SidebarRule
} {
  const clean = groupLabel.trim().slice(0, MAX_SIDEBAR_RULE_PATTERN_LENGTH)
  if (!clean) throw new Error('Group label cannot be empty.')
  if (isNonHideableGroupName(clean)) {
    throw new Error(`Group "${clean}" is a built-in default or hidden group and cannot be hidden.`)
  }
  const nextDoc = cloneOrgDoc(doc)
  const state = normalizeSidebarRulesState(nextDoc.sidebarRules, nextDoc.sectionHideRules)
  const desiredAction: SidebarRuleAction = state.mode === 'whitelist' ? 'only' : 'hide'
  const lower = clean.toLowerCase()
  const idx = state.rules.findIndex(
    rule =>
      rule.scope === GLOBAL_RULES_SCOPE
      && rule.target === 'group'
      && rule.match === 'exact'
      && rule.pattern.toLowerCase() === lower,
  )
  if (idx >= 0) {
    if (state.mode === 'whitelist') {
      const removed = state.rules[idx]!
      writeSidebarRulesToDoc(nextDoc, { mode: state.mode, rules: state.rules.filter((_, i) => i !== idx) })
      return { nextDoc, mode: state.mode, action: 'removed', rule: removed }
    }
    const updated: SidebarRule = { ...state.rules[idx]!, enabled: true, action: desiredAction }
    writeSidebarRulesToDoc(nextDoc, { mode: state.mode, rules: state.rules.map((r, i) => (i === idx ? updated : r)) })
    return { nextDoc, mode: state.mode, action: 'enabled', rule: updated }
  }
  const created: SidebarRule = {
    id: randomUUID(),
    enabled: true,
    scope: GLOBAL_RULES_SCOPE,
    target: 'group',
    match: 'exact',
    pattern: clean,
    action: desiredAction,
  }
  writeSidebarRulesToDoc(nextDoc, {
    mode: state.mode,
    rules: [...state.rules.slice(0, MAX_SIDEBAR_RULES - 1), created],
  })
  return { nextDoc, mode: state.mode, action: 'added', rule: created }
}

export function applyAddSidebarRule(
  doc: Record<string, unknown>,
  input: {
    readonly id?: string
    readonly enabled: boolean
    readonly scope: string
    readonly target: SidebarRuleTarget
    readonly match: SidebarRuleMatch
    readonly pattern: string
    readonly action?: SidebarRuleAction
  },
): { readonly nextDoc: Record<string, unknown>; readonly rule: SidebarRule; readonly replacedExisting: boolean } {
  const cleanScope = input.scope.trim()
  if (!cleanScope) throw new Error('Rule scope cannot be empty.')
  const nextDoc = cloneOrgDoc(doc)
  const state = normalizeSidebarRulesState(nextDoc.sidebarRules, nextDoc.sectionHideRules)
  const resolvedAction: SidebarRuleAction = input.action
    ?? (input.target === 'group'
      ? (state.mode === 'whitelist' ? 'only' : 'hide')
      : (cleanScope === GLOBAL_RULES_SCOPE && state.mode === 'whitelist' ? 'only' : 'subgroup'))
  const validation = validateSidebarRule({
    scope: cleanScope,
    target: input.target,
    match: input.match,
    pattern: input.pattern,
    action: resolvedAction,
  })
  if (!validation.valid) throw new Error(validation.reason)
  const cleanPattern = isDevicePresenceMatch(input.match)
    ? ''
    : isActivityRuleMatch(input.match)
    ? String(parseActivityRuleDays(input.pattern)!)
    : input.pattern.trim()

  const dupIdx = state.rules.findIndex(
    rule =>
      rule.scope === cleanScope
      && rule.target === input.target
      && rule.match === input.match
      && rule.action === resolvedAction
      && rule.pattern.toLowerCase() === cleanPattern.toLowerCase(),
  )
  let nextRules: SidebarRule[]
  let savedRule: SidebarRule
  let replacedExisting = false
  if (dupIdx >= 0) {
    replacedExisting = true
    savedRule = { ...state.rules[dupIdx]!, enabled: input.enabled }
    nextRules = state.rules.map((rule, idx) => (idx === dupIdx ? savedRule : rule))
  } else {
    if (state.rules.length >= MAX_SIDEBAR_RULES) {
      throw new Error(`Maximum of ${MAX_SIDEBAR_RULES} sidebar rules reached.`)
    }
    savedRule = {
      id: (input.id?.trim() || randomUUID()).slice(0, MAX_SIDEBAR_RULE_ID_LENGTH),
      enabled: input.enabled,
      scope: cleanScope,
      target: input.target,
      match: input.match,
      pattern: cleanPattern,
      action: resolvedAction,
    }
    nextRules = [...state.rules, savedRule]
  }
  writeSidebarRulesToDoc(nextDoc, { mode: state.mode, rules: nextRules })
  return { nextDoc, rule: savedRule, replacedExisting }
}

export function applySetSidebarRuleEnabled(
  doc: Record<string, unknown>,
  ruleId: string,
  enabled: boolean,
  scopeFilter?: string,
): { readonly nextDoc: Record<string, unknown>; readonly rule: SidebarRule } {
  const nextDoc = cloneOrgDoc(doc)
  const state = normalizeSidebarRulesState(nextDoc.sidebarRules, nextDoc.sectionHideRules)
  const idx = state.rules.findIndex(rule => rule.id === ruleId && (!scopeFilter || rule.scope === scopeFilter))
  if (idx < 0) {
    throw new Error(`Rule "${ruleId}" not found${scopeFilter ? ` in scope "${scopeFilter}"` : ''}.`)
  }
  const updated: SidebarRule = { ...state.rules[idx]!, enabled }
  writeSidebarRulesToDoc(nextDoc, { mode: state.mode, rules: state.rules.map((r, i) => (i === idx ? updated : r)) })
  return { nextDoc, rule: updated }
}

export function applyRemoveSidebarRule(
  doc: Record<string, unknown>,
  ruleId: string,
  scopeFilter?: string,
): { readonly nextDoc: Record<string, unknown>; readonly removed: boolean } {
  const nextDoc = cloneOrgDoc(doc)
  const state = normalizeSidebarRulesState(nextDoc.sidebarRules, nextDoc.sectionHideRules)
  const filtered = state.rules.filter(rule => !(rule.id === ruleId && (!scopeFilter || rule.scope === scopeFilter)))
  if (filtered.length === state.rules.length) return { nextDoc, removed: false }
  writeSidebarRulesToDoc(nextDoc, { mode: state.mode, rules: filtered })
  return { nextDoc, removed: true }
}

export function applyClearSidebarRules(
  doc: Record<string, unknown>,
  options: { readonly scope?: string; readonly all?: boolean },
): { readonly nextDoc: Record<string, unknown>; readonly removedCount: number } {
  const nextDoc = cloneOrgDoc(doc)
  const state = normalizeSidebarRulesState(nextDoc.sidebarRules, nextDoc.sectionHideRules)
  const filtered = options.all ? [] : state.rules.filter(rule => rule.scope !== options.scope)
  const removedCount = state.rules.length - filtered.length
  if (removedCount === 0) return { nextDoc, removedCount: 0 }
  writeSidebarRulesToDoc(nextDoc, { mode: state.mode, rules: filtered })
  return { nextDoc, removedCount }
}

export function summarizeConversationsOrg(doc: Record<string, unknown>) {
  const sidebarRules = normalizeSidebarRulesState(doc.sidebarRules, doc.sectionHideRules)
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
  let pinnedSessionCount = 0
  let groupedSessionCount = 0
  const tagMap = new Map<string, string>()
  for (const [k, raw] of Object.entries(sessions)) {
    if (!isPlainRecord(raw)) continue
    if (raw.hidden === true) manuallyHidden.push(k)
    else if (raw.hidden === false) manuallyShown.push(k)
    if (raw.pinned === true) pinnedSessionCount += 1
    if (typeof raw.groupId === 'string' && raw.groupId.trim()) groupedSessionCount += 1
    if (Array.isArray(raw.tags)) {
      for (const t of raw.tags) {
        if (typeof t !== 'string' || !t.trim()) continue
        const lower = t.trim().toLocaleLowerCase()
        if (!tagMap.has(lower)) tagMap.set(lower, t.trim())
      }
    }
  }
  const tags = [...tagMap.values()].sort((a, b) => a.localeCompare(b))
  const pinnedProjects = Array.isArray(doc.pinnedProjects)
    ? doc.pinnedProjects.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
  const archivedCount = isPlainRecord(doc.archivedSessions) ? Object.keys(doc.archivedSessions).length : 0
  const countsByScope: Record<string, number> = {}
  for (const rule of sidebarRules.rules) {
    countsByScope[rule.scope] = (countsByScope[rule.scope] ?? 0) + 1
  }
  return {
    groupMode: typeof doc.groupMode === 'string' ? doc.groupMode : 'custom',
    rulesMode: sidebarRules.mode,
    groups,
    pinnedProjects,
    pinnedSessionCount,
    groupedSessionCount,
    tagCount: tags.length,
    tags,
    archivedCount,
    manuallyHiddenCount: manuallyHidden.length,
    manuallyHidden,
    manuallyShownCount: manuallyShown.length,
    manuallyShown,
    ruleScopeCount: Object.keys(countsByScope).length,
    globalRuleCount: countsByScope[GLOBAL_RULES_SCOPE] ?? 0,
    totalRules: sidebarRules.rules.length,
    countsByScope,
    sidebarRules,
  }
}
