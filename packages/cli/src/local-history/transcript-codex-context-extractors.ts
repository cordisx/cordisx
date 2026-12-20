import type { CordisXContextSourceCategory, CordisXContextSourceItem } from '../platform-contracts.js'
import {
  estimateJsonBytes,
  extractLatestTokenUsageLines,
  extractReadableTextFromUnknown,
  extractRetainedSectionLines,
  formatByteSize,
  formatIncompleteFlag,
  formatNumber,
  MAX_INLINE_COMPACTION_SUMMARY_CHARS,
  MAX_REPLACEMENT_PREVIEWS,
  pushLatestSample,
  sanitizeExcerpt,
} from './transcript-codex-compaction-snapshot.js'
import { asObj, asStr } from './transcript-parser-common.js'

export const MAX_CONTEXT_SOURCE_CONTENT_CHARS = 128_000
export const MAX_CONTEXT_SOURCE_ITEM_NAMES = 256
export { MAX_INLINE_COMPACTION_SUMMARY_CHARS }
const EST_TOKENS_PER_IMAGE = 1_000
const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/gu

export interface ExtractedContextEntry {
  readonly id: string
  readonly category: CordisXContextSourceCategory
  readonly label: string
  readonly detail?: string
  readonly byteSize: number
  readonly estTokens: number
  readonly count?: number
  readonly itemNames?: readonly string[]
  readonly content?: string
  readonly truncated?: boolean
  readonly removedToolNamespaces?: readonly string[]
}

export interface ExtractedToolNamespace {
  readonly name: string
  readonly toolNames: readonly string[]
  readonly byteSize: number
  readonly estTokens: number
  readonly summaryText: string
}

export interface ExtractedCompactedSnapshot {
  readonly compactionItem: CordisXContextSourceItem
  readonly embeddedEntries: readonly ExtractedContextEntry[]
  readonly embeddedToolNamespaces: readonly ExtractedToolNamespace[]
}

export interface CodexContextObservation {
  readonly startOffset: number
  readonly entries?: readonly ExtractedContextEntry[]
  readonly toolNamespaces?: readonly ExtractedToolNamespace[]
  readonly compacted?: ExtractedCompactedSnapshot
}

/**
 * Estimate token count with CJK-aware heuristics matching `trace-analytics`
 * (~1.5 CJK chars/token, ~4 ASCII/code chars/token).
 */
export function estimateContextTextTokens(text: string | undefined): number {
  if (!text) return 0
  const trimmed = text.trim()
  if (!trimmed) return 0
  const cjkMatches = trimmed.match(CJK_RE)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const otherCount = Math.max(0, trimmed.length - cjkCount)
  return Math.max(1, Math.ceil(cjkCount / 1.5) + Math.ceil(otherCount / 4))
}

export function boundContextSourceContent(text: string): { readonly content: string; readonly truncated?: true } {
  if (text.length <= MAX_CONTEXT_SOURCE_CONTENT_CHARS) {
    return { content: text }
  }
  return {
    content: text.slice(0, MAX_CONTEXT_SOURCE_CONTENT_CHARS),
    truncated: true,
  }
}

export function dedupeCapContextNames(names: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const name of names) {
    const clean = name.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= MAX_CONTEXT_SOURCE_ITEM_NAMES) break
  }
  return out
}

function parseBulletNames(text: string, options: { readonly afterHeading?: string } = {}): readonly string[] {
  const lines = text.split(/\r?\n/u)
  const names: string[] = []
  let active = options.afterHeading === undefined
  for (const line of lines) {
    if (!active) {
      if (line.includes(options.afterHeading!)) active = true
      continue
    }
    if (options.afterHeading && /^#{1,3}\s/u.test(line) && !line.includes(options.afterHeading)) {
      if (names.length > 0) break
    }
    const match = /^\s*-\s+([A-Za-z0-9_.:/-]+)(?:\s*:|\s*$)/u.exec(line)
    if (match?.[1] && !line.trimStart().startsWith('- `')) {
      names.push(match[1])
    }
  }
  return names
}

function extractFirstXmlTag(text: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}>\\s*([^<\\r\\n]+?)\\s*</${tag}>`, 'u')
  const match = re.exec(text)
  return match?.[1]?.trim() || undefined
}

function extractAgentsMdDetail(text: string): string | undefined {
  const firstLine = text.split(/\r?\n/u, 1)[0]?.trim() ?? ''
  const match = /^#\s*AGENTS\.md instructions for\s+(.+)$/iu.exec(firstLine)
  return match?.[1]?.trim() || undefined
}

function extractPermissionsDetail(text: string): string | undefined {
  const match = /`sandbox_mode`\s+is\s+`([^`]+)`/u.exec(text)
  return match?.[1] ? `sandbox_mode: ${match[1]}` : undefined
}

function extractCommandSessionsDetail(text: string): string | undefined {
  const inner = extractFirstXmlTag(text, 'command_sessions')
  if (inner === 'none') return 'none'
  const lines = text.split(/\r?\n/u).filter(line => /^\s*[-*]\s+\S/u.test(line))
  if (lines.length > 0) return `${lines.length} active`
  return undefined
}

function makeTextEntry(input: {
  readonly id: string
  readonly category: CordisXContextSourceCategory
  readonly label: string
  readonly text: string
  readonly detail?: string | undefined
  readonly count?: number | undefined
  readonly itemNames?: readonly string[] | undefined
  readonly removedToolNamespaces?: readonly string[] | undefined
}): ExtractedContextEntry {
  const byteSize = Buffer.byteLength(input.text, 'utf8')
  const estTokens = estimateContextTextTokens(input.text)
  const bounded = boundContextSourceContent(input.text)
  return {
    id: input.id,
    category: input.category,
    label: input.label,
    ...(input.detail ? { detail: input.detail } : {}),
    byteSize,
    estTokens,
    ...(input.count !== undefined ? { count: input.count } : {}),
    ...(input.itemNames?.length ? { itemNames: dedupeCapContextNames(input.itemNames) } : {}),
    content: bounded.content,
    ...(bounded.truncated ? { truncated: true } : {}),
    ...(input.removedToolNamespaces?.length ? { removedToolNamespaces: input.removedToolNamespaces } : {}),
  }
}

const SIMPLE_KIND_SPECS: Readonly<
  Record<string, {
    readonly id: string
    readonly category: CordisXContextSourceCategory
    readonly label: string
    readonly detail?: (text: string) => string | undefined
  }>
> = {
  'model.base_instructions': {
    id: 'base-instructions',
    category: 'base-instructions',
    label: 'Base Instructions',
    detail: () => 'model.base_instructions',
  },
  'agents_md.instructions': {
    id: 'agents-md',
    category: 'agents-md',
    label: 'AGENTS.md',
    detail: extractAgentsMdDetail,
  },
  'generic.developer_instructions': {
    id: 'developer-instructions:generic',
    category: 'developer-instructions',
    label: 'Developer Instructions',
    detail: text => /^#\s+(.+)$/mu.exec(text)?.[1]?.trim() || undefined,
  },
  'permissions.instructions': {
    id: 'developer-instructions:permissions',
    category: 'developer-instructions',
    label: 'Permissions Instructions',
    detail: extractPermissionsDetail,
  },
  'multi_agent.role_instructions': {
    id: 'developer-instructions:multi-agent-role',
    category: 'developer-instructions',
    label: 'Multi-Agent Role',
  },
  'multi_agent.mode_instructions': {
    id: 'developer-instructions:multi-agent-mode',
    category: 'developer-instructions',
    label: 'Multi-Agent Mode',
  },
  'additional_content.heartbeat_instructions': {
    id: 'developer-instructions:heartbeat',
    category: 'developer-instructions',
    label: 'Heartbeat Instructions',
  },
  'tools.incremental_update': {
    id: 'tools:incremental-update',
    category: 'tools',
    label: 'Incremental Tool Update',
  },
  'environments.environment_context': {
    id: 'environment:context',
    category: 'environment',
    label: 'Environment Context',
    detail: text => extractFirstXmlTag(text, 'root') ?? extractFirstXmlTag(text, 'cwd'),
  },
  'additional_content.codex_apps_client_time_context': {
    id: 'environment:client-time',
    category: 'environment',
    label: 'Client Time Context',
    detail: text =>
      [extractFirstXmlTag(text, 'timezone'), extractFirstXmlTag(text, 'current_date')].filter(Boolean).join(' · ')
      || undefined,
  },
  'exec.command_sessions': {
    id: 'runtime-context:command-sessions',
    category: 'runtime-context',
    label: 'Command Sessions',
    detail: extractCommandSessionsDetail,
  },
}

const LEGACY_PREFIX_TO_KIND: readonly (readonly [string, string])[] = [
  ['# AGENTS.md instructions', 'agents_md.instructions'],
  ['<INSTRUCTIONS>', 'agents_md.instructions'],
  ['<permissions instructions>', 'permissions.instructions'],
  ['<collaboration_mode>', 'multi_agent.mode_instructions'],
  ['<heartbeat_instructions>', 'additional_content.heartbeat_instructions'],
  ['<skills_instructions>', 'host_skills.instructions'],
  ['<environment_context>', 'environments.environment_context'],
  ['<codex_apps_client_time_context>', 'additional_content.codex_apps_client_time_context'],
  ['<command_sessions>', 'exec.command_sessions'],
]

function resolveEffectiveKind(itemKind: string | undefined, trimmed: string): string | undefined {
  if (itemKind) return itemKind
  for (const [prefix, mapped] of LEGACY_PREFIX_TO_KIND) {
    if (trimmed.startsWith(prefix)) return mapped
  }
  return undefined
}

function classifyMessageContentItem(
  role: string | undefined,
  itemKind: string | undefined,
  text: string,
): ExtractedContextEntry | undefined {
  const trimmed = text.trimStart()
  if (!trimmed) return undefined
  if (
    itemKind === 'user.text'
    || itemKind === 'user.image'
    || itemKind === 'assistant.text'
    || itemKind === 'generic.turn_aborted'
  ) {
    return undefined
  }

  const effectiveKind = resolveEffectiveKind(itemKind, trimmed)
  if (effectiveKind && effectiveKind in SIMPLE_KIND_SPECS) {
    const spec = SIMPLE_KIND_SPECS[effectiveKind]!
    return makeTextEntry({
      id: spec.id,
      category: spec.category,
      label: spec.label,
      detail: spec.detail?.(text),
      text,
    })
  }

  if (effectiveKind === 'host_skills.instructions') {
    const isUpdate = text.includes('## Host skills update')
    const skillNames = parseBulletNames(text, { afterHeading: '### Available skills' })
    const allNames = skillNames.length > 0 ? skillNames : parseBulletNames(text)
    return makeTextEntry({
      id: isUpdate ? 'skills:host-skills-update' : 'skills:host-skills',
      category: 'skills',
      label: isUpdate ? 'Host Skills Update' : 'Host Skills',
      ...(allNames.length > 0
        ? { detail: `${allNames.length} skills`, count: allNames.length, itemNames: allNames }
        : {}),
      text,
    })
  }

  if (effectiveKind === 'tools.deferred_namespaces') {
    const isRemoval = text.includes('Removed deferred tool namespaces')
    const nsNames = parseBulletNames(text)
    return makeTextEntry({
      id: isRemoval ? 'tools:removed-deferred-namespaces' : 'tools:deferred-namespaces',
      category: 'tools',
      label: isRemoval ? 'Removed Deferred Namespaces' : 'Deferred Tool Namespaces',
      ...(nsNames.length > 0
        ? { detail: `${nsNames.length} namespaces`, count: nsNames.length, itemNames: nsNames }
        : {}),
      text,
    })
  }

  if (effectiveKind === 'tools.removed_definition') {
    const removed = parseBulletNames(text)
    return makeTextEntry({
      id: 'tools:removed-definition',
      category: 'tools',
      label: 'Removed Tool Definitions',
      ...(removed.length > 0
        ? {
          detail: `${removed.length} removed`,
          count: removed.length,
          itemNames: removed,
          removedToolNamespaces: removed,
        }
        : {}),
      text,
    })
  }

  if (
    effectiveKind === 'browser_tabs'
    || effectiveKind?.includes('browser_tabs')
    || effectiveKind?.includes('in_app_browser')
    || trimmed.startsWith('<in-app-browser-context>')
    || trimmed.startsWith('<browser_tabs>')
    || text.includes('<in-app-browser-context>')
  ) {
    return makeTextEntry({
      id: 'runtime-context:browser-tabs',
      category: 'runtime-context',
      label: 'Browser Context',
      text,
    })
  }

  if ((role === 'developer' || role === 'system') && itemKind !== 'unknown') {
    const slug = (itemKind ?? role).replace(/[^A-Za-z0-9._-]+/gu, '-')
    return makeTextEntry({
      id: `developer-instructions:${slug}`,
      category: 'developer-instructions',
      label: itemKind ? `Instructions (${itemKind})` : 'Developer Instructions',
      text,
    })
  }

  return undefined
}

function extractEntriesFromMessagePayload(payload: Record<string, unknown>): readonly ExtractedContextEntry[] {
  const role = asStr(payload.role)
  if (role === 'assistant') return []
  const meta = asObj(payload.internal_chat_message_metadata_passthrough)
  const kinds = Array.isArray(meta?.content_item_kinds) ? meta.content_item_kinds : undefined
  const content = payload.content

  if (typeof content === 'string') {
    const kind0 = typeof kinds?.[0] === 'string' ? kinds[0] : undefined
    const entry = classifyMessageContentItem(role, kind0, content)
    return entry ? [entry] : []
  }
  if (!Array.isArray(content)) return []

  const entries: ExtractedContextEntry[] = []
  for (let i = 0; i < content.length; i += 1) {
    const part = asObj(content[i])
    if (!part || typeof part.text !== 'string') continue
    const itemKind = typeof kinds?.[i] === 'string' ? kinds[i] : undefined
    const entry = classifyMessageContentItem(role, itemKind, part.text)
    if (entry) entries.push(entry)
  }
  return entries
}

function firstSentence(text: string | undefined, maxChars = 140): string | undefined {
  if (!text) return undefined
  const firstLine = text.split(/\r?\n/u).find(line => line.trim().length > 0)?.trim()
  if (!firstLine) return undefined
  return firstLine.length <= maxChars ? firstLine : `${firstLine.slice(0, maxChars - 1)}…`
}

function extractToolNamespacesFromPayload(payload: Record<string, unknown>): readonly ExtractedToolNamespace[] {
  const tools = payload.tools
  if (!Array.isArray(tools) || tools.length === 0) return []

  const namespaces: ExtractedToolNamespace[] = []
  const flatToolNames: string[] = []
  const flatLines: string[] = []
  let flatBytes = 0

  for (const rawTool of tools) {
    const tool = asObj(rawTool)
    if (!tool) continue
    const type = asStr(tool.type)
    const name = asStr(tool.name)
    const subTools = Array.isArray(tool.tools) ? tool.tools : undefined
    if (type === 'namespace' || subTools) {
      const nsName = name ?? 'namespace'
      const nsByteSize = estimateJsonBytes(tool)
      const nsToolNames: string[] = []
      const lines: string[] = []
      const nsDesc = firstSentence(asStr(tool.description))
      lines.push(`## ${nsName}${nsDesc ? ` — ${nsDesc}` : ''}`)
      if (subTools) {
        for (const rawSub of subTools) {
          const sub = asObj(rawSub)
          const subName = asStr(sub?.name)
          if (!subName) continue
          const fullName = `${nsName}.${subName}`
          nsToolNames.push(fullName)
          const subDesc = firstSentence(asStr(sub?.description), 120)
          lines.push(`- ${fullName}${subDesc ? `: ${subDesc}` : ''}`)
        }
      }
      namespaces.push({
        name: nsName,
        toolNames: nsToolNames.length > 0 ? nsToolNames : [nsName],
        byteSize: nsByteSize,
        estTokens: Math.max(1, Math.ceil(nsByteSize / 4)),
        summaryText: lines.join('\n'),
      })
    } else if (name) {
      flatToolNames.push(name)
      flatBytes += estimateJsonBytes(tool)
      const desc = firstSentence(asStr(tool.description), 120)
      flatLines.push(`- ${name}${desc ? `: ${desc}` : ''}`)
    }
  }

  if (flatToolNames.length > 0) {
    namespaces.push({
      name: 'tools',
      toolNames: flatToolNames,
      byteSize: flatBytes,
      estTokens: Math.max(1, Math.ceil(flatBytes / 4)),
      summaryText: ['## tools', ...flatLines].join('\n'),
    })
  }

  return namespaces
}

function estimateReplacementItemHistoryCost(item: Record<string, unknown>): {
  readonly bytes: number
  readonly tokens: number
  readonly images: number
  readonly encryptedBytes: number
} {
  const type = asStr(item.type)
  if (type === 'compaction' && typeof item.encrypted_content === 'string') {
    const encBytes = Buffer.byteLength(item.encrypted_content, 'utf8')
    return {
      bytes: encBytes,
      tokens: Math.max(1, Math.ceil(encBytes / 4)),
      images: 0,
      encryptedBytes: encBytes,
    }
  }

  if (type === 'message') {
    const content = item.content
    if (typeof content === 'string') {
      return {
        bytes: Buffer.byteLength(content, 'utf8'),
        tokens: estimateContextTextTokens(content),
        images: 0,
        encryptedBytes: 0,
      }
    }
    if (Array.isArray(content)) {
      let bytes = 0
      let tokens = 0
      let images = 0
      for (const rawPart of content) {
        const part = asObj(rawPart)
        if (!part) continue
        if (part.type === 'input_image' && typeof part.image_url === 'string') {
          bytes += Buffer.byteLength(part.image_url, 'utf8')
          tokens += EST_TOKENS_PER_IMAGE
          images += 1
        } else if (typeof part.text === 'string') {
          bytes += Buffer.byteLength(part.text, 'utf8')
          tokens += estimateContextTextTokens(part.text)
        } else {
          const partBytes = estimateJsonBytes(part)
          bytes += partBytes
          tokens += Math.ceil(partBytes / 4)
        }
      }
      return { bytes, tokens, images, encryptedBytes: 0 }
    }
  }

  if (type === 'function_call_output' || type === 'custom_tool_call_output') {
    if (typeof item.output === 'string') {
      return {
        bytes: Buffer.byteLength(item.output, 'utf8'),
        tokens: estimateContextTextTokens(item.output),
        images: 0,
        encryptedBytes: 0,
      }
    }
  }

  const rawBytes = estimateJsonBytes(item)
  return {
    bytes: rawBytes,
    tokens: Math.max(1, Math.ceil(rawBytes / 4)),
    images: 0,
    encryptedBytes: 0,
  }
}

function extractCompactedSnapshot(
  payload: Record<string, unknown>,
  options: { readonly includeEmbedded?: boolean; readonly maxChars?: number } = {},
): ExtractedCompactedSnapshot | undefined {
  const includeEmbedded = options.includeEmbedded !== false
  const windowNumber = typeof payload.window_number === 'number' && Number.isFinite(payload.window_number)
    ? Math.round(payload.window_number)
    : undefined
  const windowId = asStr(payload.window_id)
  const compactionResponseId = asStr(payload.compaction_response_id)
  const rawMessage = typeof payload.message === 'string' ? payload.message.trim() : ''
  const topLevelEncryptedBytes = typeof payload.encrypted_content === 'string'
    ? Buffer.byteLength(payload.encrypted_content, 'utf8')
    : 0
  const replacementHistory = Array.isArray(payload.replacement_history) ? payload.replacement_history : []
  const retainedContext = payload.retained_context
  const retainedContextBytes = retainedContext !== undefined && retainedContext !== null
    ? estimateJsonBytes(retainedContext)
    : 0
  const retainedContextObj = asObj(retainedContext)
  const retainedKeys = retainedContextObj ? Object.keys(retainedContextObj) : []
  const latestUsageLines = extractLatestTokenUsageLines(payload.latest_token_usage_record)

  if (
    replacementHistory.length === 0
    && retainedContextBytes === 0
    && !rawMessage
    && windowNumber === undefined
    && topLevelEncryptedBytes === 0
    && latestUsageLines.length === 0
  ) {
    return undefined
  }

  const roleStats = new Map<string, { count: number; bytes: number }>()
  const rolePreviews = new Map<string, string[]>()
  const embeddedEntries: ExtractedContextEntry[] = []
  const embeddedToolNamespaces: ExtractedToolNamespace[] = []
  const encryptedItemIds: string[] = []
  const devLabels: string[] = []
  const devLabelSet = new Set<string>()
  const toolNsNames: string[] = []
  const toolNsSet = new Set<string>()

  const pushDevLabel = (label: string) => {
    const clean = sanitizeExcerpt(label, 80)
    if (!clean || devLabelSet.has(clean) || devLabels.length >= 8) return
    devLabelSet.add(clean)
    devLabels.push(clean)
  }

  const pushToolNs = (name: string) => {
    const clean = name.trim()
    if (!clean || toolNsSet.has(clean) || toolNsNames.length >= 8) return
    toolNsSet.add(clean)
    toolNsNames.push(clean)
  }

  const pushRolePreview = (bucketKey: string, preview: string | undefined) => {
    if (!preview) return
    let list = rolePreviews.get(bucketKey)
    if (!list) {
      list = []
      rolePreviews.set(bucketKey, list)
    }
    pushLatestSample(list, preview, MAX_REPLACEMENT_PREVIEWS)
  }

  let historyBytes = 0
  let historyTokens = 0
  let totalReplacementBytes = 0
  let totalImages = 0
  let totalEncryptedBytes = topLevelEncryptedBytes
  if (topLevelEncryptedBytes > 0) {
    const topId = asStr(payload.id) ?? asStr(payload.item_id)
    if (topId) encryptedItemIds.push(topId)
  }

  for (const rawItem of replacementHistory) {
    const item = asObj(rawItem)
    if (!item) continue
    const itemType = asStr(item.type)
    const itemRole = asStr(item.role)
    const bucketKey = itemRole ?? itemType ?? 'other'
    const bucket = roleStats.get(bucketKey) ?? { count: 0, bytes: 0 }
    bucket.count += 1

    if (itemType === 'additional_tools') {
      const namespaces = extractToolNamespacesFromPayload(item)
      const toolBytes = namespaces.reduce((sum, ns) => sum + ns.byteSize, 0)
      bucket.bytes += toolBytes
      totalReplacementBytes += toolBytes
      roleStats.set(bucketKey, bucket)
      for (const ns of namespaces) pushToolNs(ns.name)
      if (includeEmbedded) embeddedToolNamespaces.push(...namespaces)
      continue
    }

    if (itemType === 'compaction') {
      const cost = estimateReplacementItemHistoryCost(item)
      bucket.bytes += cost.bytes
      totalReplacementBytes += cost.bytes
      historyBytes += cost.bytes
      historyTokens += cost.tokens
      totalEncryptedBytes += cost.encryptedBytes
      roleStats.set(bucketKey, bucket)
      const cmpId = asStr(item.id)
      if (cmpId && !encryptedItemIds.includes(cmpId)) encryptedItemIds.push(cmpId)
      if (cost.encryptedBytes > 0) {
        pushRolePreview(
          bucketKey,
          `${cmpId ? `${cmpId} ` : ''}(encrypted, ${formatByteSize(cost.encryptedBytes)})`,
        )
      }
      continue
    }

    if (itemType === 'message') {
      const extracted = extractEntriesFromMessagePayload(item)
      if (extracted.length > 0) {
        const promptBytes = extracted.reduce((sum, e) => sum + e.byteSize, 0)
        bucket.bytes += promptBytes
        totalReplacementBytes += promptBytes
        roleStats.set(bucketKey, bucket)
        for (const e of extracted) {
          pushDevLabel(e.detail ? `${e.label} (${e.detail})` : e.label)
        }
        if (includeEmbedded) embeddedEntries.push(...extracted)
        continue
      }
      const userText = sanitizeExcerpt(extractReadableTextFromUnknown(item.content), 160)
      if (userText) {
        const label = itemRole === 'developer' || itemRole === 'system' ? itemRole : itemRole ?? 'message'
        if (itemRole === 'developer' || itemRole === 'system') pushDevLabel(userText)
        else pushRolePreview(bucketKey, `[${label}] ${userText}`)
      }
    } else if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
      const callId = asStr(item.call_id)
      const preview = sanitizeExcerpt(extractReadableTextFromUnknown(item.output), 120)
      if (preview) {
        pushRolePreview(bucketKey, `${callId ? `[${callId}] ` : ''}${preview}`)
      }
    }

    const cost = estimateReplacementItemHistoryCost(item)
    bucket.bytes += cost.bytes
    totalReplacementBytes += cost.bytes
    historyBytes += cost.bytes
    historyTokens += cost.tokens
    totalImages += cost.images
    totalEncryptedBytes += cost.encryptedBytes
    roleStats.set(bucketKey, bucket)
  }

  const sortedRoles = [...roleStats.entries()].sort((a, b) => b[1].count - a[1].count)
  const itemNames = dedupeCapContextNames(sortedRoles.map(([role, st]) => `${role} (${st.count})`))

  const detailParts: string[] = []
  if (windowNumber !== undefined) detailParts.push(`Window #${windowNumber}`)
  if (totalEncryptedBytes > 0) detailParts.push(`encrypted ${formatByteSize(totalEncryptedBytes)}`)
  if (replacementHistory.length > 0) detailParts.push(`${replacementHistory.length} items`)
  if (retainedContextBytes > 0) detailParts.push(`retained_context ${formatByteSize(retainedContextBytes)}`)

  const summaryLines: string[] = [
    `Compaction window: ${windowNumber !== undefined ? `#${windowNumber}` : 'latest'}${
      windowId ? ` (${windowId})` : ''
    }`,
  ]
  if (compactionResponseId) summaryLines.push(`Compaction response: ${compactionResponseId}`)
  summaryLines.push(
    `replacement_history: ${replacementHistory.length} items (${formatByteSize(totalReplacementBytes)})`,
    ...sortedRoles.map(([role, st]) => `- ${role}: ${st.count} items (${formatByteSize(st.bytes)})`),
  )
  if (totalImages > 0) summaryLines.push(`- embedded images: ${totalImages}`)
  if (totalEncryptedBytes > 0) {
    summaryLines.push(`- encrypted compaction payload: ${formatByteSize(totalEncryptedBytes)}`)
  }
  if (retainedContextBytes > 0) {
    summaryLines.push(
      `retained_context: ${formatByteSize(retainedContextBytes)}${
        retainedKeys.length > 0 ? ` [${retainedKeys.slice(0, 10).join(', ')}]` : ''
      }`,
    )
  }

  if (totalEncryptedBytes > 0) {
    summaryLines.push(
      '',
      '## Encrypted Summary',
      '- Notice: OpenAI/Codex server-side compaction summary is encrypted and cannot be decrypted locally.',
      ...encryptedItemIds.map(id => `- Item ID: ${id}`),
      `- Encrypted payload size: ${formatByteSize(totalEncryptedBytes)} (${formatNumber(totalEncryptedBytes)} bytes)`,
      ...(windowNumber !== undefined || windowId
        ? [`- Window: ${windowNumber !== undefined ? `#${windowNumber}` : 'latest'}${windowId ? ` (${windowId})` : ''}`]
        : []),
      ...(compactionResponseId ? [`- Compaction response ID: ${compactionResponseId}`] : []),
    )
  }

  if (replacementHistory.length > 0) {
    summaryLines.push('', '## Replacement History')
    for (const [role, st] of sortedRoles) {
      let suffix = ''
      if (role === 'developer' && devLabels.length > 0) {
        suffix = ` — ${devLabels.join(', ')}`
      } else if (role === 'additional_tools' && toolNsNames.length > 0) {
        suffix = ` — ${toolNsNames.join(', ')}`
      }
      summaryLines.push(`- ${role}: ${st.count} items (${formatByteSize(st.bytes)})${suffix}`)
      const previews = rolePreviews.get(role)
      if (previews) {
        for (const p of previews) summaryLines.push(`  - ${p}`)
      }
    }
  }

  if (retainedContextObj) {
    const userLines = extractRetainedSectionLines('## Retained User Messages', retainedContextObj.user_messages)
    if (userLines.length > 0) summaryLines.push('', ...userLines)

    const assistantLines = extractRetainedSectionLines(
      '## Retained Assistant Messages',
      retainedContextObj.assistant_messages,
    )
    if (assistantLines.length > 0) summaryLines.push('', ...assistantLines)

    const deliveryLines = extractRetainedSectionLines(
      '## Sender Deliveries',
      retainedContextObj.sender_deliveries,
    )
    const verifiedAnswers = Array.isArray(retainedContextObj.verified_answers)
      ? retainedContextObj.verified_answers.length
      : typeof retainedContextObj.verified_answers === 'number' && Number.isFinite(retainedContextObj.verified_answers)
      ? Math.round(retainedContextObj.verified_answers)
      : undefined
    const incompleteSummary = formatIncompleteFlag(retainedContextObj.incomplete)
    if (deliveryLines.length > 0 || verifiedAnswers !== undefined || incompleteSummary) {
      if (deliveryLines.length > 0) {
        summaryLines.push('', ...deliveryLines)
      } else {
        summaryLines.push('', '## Sender Deliveries')
      }
      if (verifiedAnswers !== undefined) summaryLines.push(`- Verified answers: ${verifiedAnswers}`)
      if (incompleteSummary) summaryLines.push(`- Incomplete: ${incompleteSummary}`)
    }
  }

  if (latestUsageLines.length > 0) {
    summaryLines.push('', ...latestUsageLines)
  }

  if (rawMessage) {
    summaryLines.push('', '## Plaintext Summary', rawMessage)
  }

  const effectiveBytes = historyBytes > 0 || topLevelEncryptedBytes > 0
    ? historyBytes + topLevelEncryptedBytes + retainedContextBytes
    : retainedContextBytes > 0
    ? retainedContextBytes
    : rawMessage
    ? Buffer.byteLength(rawMessage, 'utf8')
    : Buffer.byteLength(summaryLines.join('\n'), 'utf8')
  const effectiveTokens = historyTokens > 0
    ? historyTokens + (topLevelEncryptedBytes > 0 ? Math.max(1, Math.ceil(topLevelEncryptedBytes / 4)) : 0)
    : topLevelEncryptedBytes > 0
    ? Math.max(1, Math.ceil(topLevelEncryptedBytes / 4))
    : retainedContextBytes > 0
    ? Math.max(1, Math.ceil(retainedContextBytes / 4))
    : estimateContextTextTokens(rawMessage || summaryLines.join('\n'))

  const joined = summaryLines.join('\n')
  const maxChars = options.maxChars ?? MAX_CONTEXT_SOURCE_CONTENT_CHARS
  const bounded = joined.length <= maxChars
    ? { content: joined }
    : { content: joined.slice(0, maxChars), truncated: true as const }

  const compactionItem: CordisXContextSourceItem = {
    id: 'compacted-history',
    category: 'compacted-history',
    label: windowNumber !== undefined ? `Compacted History (Window #${windowNumber})` : 'Compacted History',
    ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
    byteSize: effectiveBytes,
    estTokens: effectiveTokens,
    ...(replacementHistory.length > 0 ? { count: replacementHistory.length } : {}),
    ...(itemNames.length > 0 ? { itemNames } : {}),
    content: bounded.content,
    ...(bounded.truncated ? { truncated: true } : {}),
  }

  return { compactionItem, embeddedEntries, embeddedToolNamespaces }
}

/**
 * Formats a compact, memory-safe structured summary from a Codex `compacted` payload
 * suitable for inline turn items (without retaining raw ciphertext or full history arrays).
 */
export function extractCodexCompactionInlineSummary(payload: Record<string, unknown>): string | undefined {
  const snapshot = extractCompactedSnapshot(payload, {
    includeEmbedded: false,
    maxChars: MAX_INLINE_COMPACTION_SUMMARY_CHARS,
  })
  return snapshot?.compactionItem.content
}

/**
 * Extracts a lightweight, already-bounded context observation from a single Codex rollout record
 * without retaining large `replacement_history` or raw `additional_tools` objects in memory.
 */
export function extractCodexContextObservation(
  record: Record<string, unknown>,
  startOffset: number,
  options: { readonly skipCompactedPayload?: boolean } = {},
): CodexContextObservation | undefined {
  const type = record.type
  const payload = asObj(record.payload)
  if (!payload) return undefined

  if (type === 'session_meta') {
    const rawBase = payload.base_instructions
    const baseText = typeof rawBase === 'string' ? rawBase : asStr(asObj(rawBase)?.text)
    if (!baseText?.trim()) return undefined
    const provenance = asStr(asObj(rawBase)?.provenance)
    return {
      startOffset,
      entries: [
        makeTextEntry({
          id: 'base-instructions',
          category: 'base-instructions',
          label: 'Base Instructions',
          detail: provenance ?? 'session_meta',
          text: baseText,
        }),
      ],
    }
  }

  if (type === 'compacted') {
    if (options.skipCompactedPayload) return undefined
    const compacted = extractCompactedSnapshot(payload)
    return compacted ? { startOffset, compacted } : undefined
  }

  if (type === 'response_item') {
    const pt = payload.type
    if (pt === 'additional_tools') {
      const toolNamespaces = extractToolNamespacesFromPayload(payload)
      return toolNamespaces.length > 0 ? { startOffset, toolNamespaces } : undefined
    }
    if (pt === 'message') {
      const entries = extractEntriesFromMessagePayload(payload)
      return entries.length > 0 ? { startOffset, entries } : undefined
    }
  }

  return undefined
}
