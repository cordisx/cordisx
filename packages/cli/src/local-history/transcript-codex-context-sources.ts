import type { CordisXContextSourceCategory, CordisXContextSourceItem } from '../platform-contracts.js'
import { readHeadJsonLines, scanJsonLinesBackward } from './jsonl-tail-scanner.js'
import {
  boundContextSourceContent,
  type CodexContextObservation,
  dedupeCapContextNames,
  estimateContextTextTokens,
  extractCodexCompactionInlineSummary,
  extractCodexContextObservation,
  type ExtractedContextEntry,
  type ExtractedToolNamespace,
  MAX_CONTEXT_SOURCE_CONTENT_CHARS,
} from './transcript-codex-context-extractors.js'
import { isCodexCompactedRawLine } from './transcript-parser-common.js'

export {
  type CodexContextObservation,
  estimateContextTextTokens,
  extractCodexCompactionInlineSummary,
  extractCodexContextObservation,
  MAX_CONTEXT_SOURCE_CONTENT_CHARS,
}

export const CODEX_CONTEXT_HEAD_MAX_BYTES = 256 * 1024
export const CODEX_CONTEXT_HEAD_MAX_LINES = 64
export const CODEX_CONTEXT_HEAD_MAX_LINE_BYTES = 4 * 1024 * 1024
export const MAX_CONTEXT_SOURCE_ITEMS = 24

const CATEGORY_ORDER: Readonly<Record<CordisXContextSourceCategory, number>> = {
  'base-instructions': 0,
  'agents-md': 1,
  'developer-instructions': 2,
  'skills': 3,
  'tools': 4,
  'environment': 5,
  'runtime-context': 6,
  'compacted-history': 7,
}

export class CodexContextSourceCollector {
  private readonly entriesById = new Map<string, CordisXContextSourceItem>()
  private readonly toolNamespaces = new Map<string, ExtractedToolNamespace>()
  private readonly seenOffsets = new Set<number>()
  private compactedItem: CordisXContextSourceItem | undefined

  applyObservation(obs: CodexContextObservation): void {
    if (this.seenOffsets.has(obs.startOffset)) return
    this.seenOffsets.add(obs.startOffset)

    if (obs.compacted) {
      // A compaction rebuilds the active prompt window; replace embedded prompt state cleanly.
      this.compactedItem = obs.compacted.compactionItem
      if (obs.compacted.embeddedToolNamespaces.length > 0) {
        this.toolNamespaces.clear()
        for (const ns of obs.compacted.embeddedToolNamespaces) {
          this.toolNamespaces.set(ns.name, ns)
        }
      }
      this.entriesById.delete('skills:host-skills-update')
      this.entriesById.delete('tools:incremental-update')
      this.entriesById.delete('tools:removed-definition')
      this.entriesById.delete('tools:removed-deferred-namespaces')
      for (const entry of obs.compacted.embeddedEntries) {
        this.applyEntry(entry)
      }
    }

    if (obs.toolNamespaces) {
      for (const ns of obs.toolNamespaces) {
        this.toolNamespaces.set(ns.name, ns)
      }
    }

    if (obs.entries) {
      for (const entry of obs.entries) {
        this.applyEntry(entry)
      }
    }
  }

  private applyEntry(entry: ExtractedContextEntry): void {
    if (entry.removedToolNamespaces) {
      for (const removed of entry.removedToolNamespaces) {
        this.toolNamespaces.delete(removed)
      }
    }
    if (entry.id === 'skills:host-skills') {
      this.entriesById.delete('skills:host-skills-update')
    }
    const { removedToolNamespaces: _removed, ...item } = entry
    this.entriesById.set(item.id, item)
  }

  finalize(): readonly CordisXContextSourceItem[] {
    const out: CordisXContextSourceItem[] = [...this.entriesById.values()]

    if (this.toolNamespaces.size > 0) {
      const namespaces = [...this.toolNamespaces.values()]
      const allToolNames = namespaces.flatMap(ns => ns.toolNames)
      const totalBytes = namespaces.reduce((sum, ns) => sum + ns.byteSize, 0)
      const totalTokens = namespaces.reduce((sum, ns) => sum + ns.estTokens, 0)
      const nsList = namespaces.map(ns => ns.name)
      const detail = `${namespaces.length} ${
        namespaces.length === 1 ? 'namespace' : 'namespaces'
      } · ${allToolNames.length} ${allToolNames.length === 1 ? 'tool' : 'tools'} (${nsList.slice(0, 6).join(', ')}${
        nsList.length > 6 ? ', …' : ''
      })`
      const bounded = boundContextSourceContent(namespaces.map(ns => ns.summaryText).join('\n\n'))
      out.push({
        id: 'tools:additional-tools',
        category: 'tools',
        label: 'Tool Definitions',
        detail,
        byteSize: totalBytes,
        estTokens: totalTokens,
        count: allToolNames.length,
        itemNames: dedupeCapContextNames(allToolNames),
        content: bounded.content,
        ...(bounded.truncated ? { truncated: true } : {}),
      })
    }

    if (this.compactedItem) {
      out.push(this.compactedItem)
    }

    return out
      .filter(item => item.byteSize > 0)
      .sort((a, b) => {
        const catDiff = CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category]
        if (catDiff !== 0) return catDiff
        return b.estTokens - a.estTokens
      })
      .slice(0, MAX_CONTEXT_SOURCE_ITEMS)
  }
}

/**
 * Performs a bounded head read (first 256 KB) of a Codex rollout JSONL file to capture
 * initial system instructions, AGENTS.md, developer instructions, host skills, and tool schemas.
 */
export async function readCodexRolloutHeadContextObservations(
  filePath: string,
): Promise<readonly CodexContextObservation[]> {
  const head = await readHeadJsonLines(filePath, {
    maxBytes: CODEX_CONTEXT_HEAD_MAX_BYTES,
    maxLines: CODEX_CONTEXT_HEAD_MAX_LINES,
    maxLineBytes: CODEX_CONTEXT_HEAD_MAX_LINE_BYTES,
  })
  const out: CodexContextObservation[] = []
  for (const { record, startOffset } of head.records) {
    const obs = extractCodexContextObservation(record, startOffset)
    if (obs) out.push(obs)
  }
  return out
}

/**
 * Merges head observations (if the tail scan did not reach byte 0) with tail observations
 * in ascending byte-offset order and produces bounded `CordisXContextSourceItem[]`.
 */
export async function buildCodexContextSources(input: {
  readonly filePath: string
  readonly reachedBeginning: boolean
  readonly tailObservations: readonly CodexContextObservation[]
}): Promise<readonly CordisXContextSourceItem[]> {
  const collector = new CodexContextSourceCollector()
  if (!input.reachedBeginning) {
    const headObs = await readCodexRolloutHeadContextObservations(input.filePath).catch(() => [])
    for (const obs of headObs) {
      collector.applyObservation(obs)
    }
  }
  const orderedTail = [...input.tailObservations].sort((a, b) => a.startOffset - b.startOffset)
  for (const obs of orderedTail) {
    collector.applyObservation(obs)
  }
  return collector.finalize()
}

const STANDALONE_TAIL_SCAN_MAX_BYTES = 6 * 1024 * 1024
const STANDALONE_SKIP_MARKERS = [
  Buffer.from('"world_state"'),
  Buffer.from('"custom_tool_call_output"'),
  Buffer.from('"function_call_output"'),
]

/**
 * Standalone fast bounded context-source reader for Codex rollout files (used when enriching
 * live Codex projections that do not include rollout metadata).
 */
export async function readCodexRolloutContextSources(
  filePath: string,
): Promise<readonly CordisXContextSourceItem[]> {
  const tailObservations: CodexContextObservation[] = []
  let seenCompacted = false
  const scan = await scanJsonLinesBackward(filePath, {
    maxLineBytes: 32 * 1024 * 1024,
    maxScannedBytes: STANDALONE_TAIL_SCAN_MAX_BYTES,
    shouldSkipRawLine: buf => {
      if (buf.length < 4096) return false
      if (isCodexCompactedRawLine(buf)) return seenCompacted
      const prefix = buf.length > 512 ? buf.subarray(0, 512) : buf
      return STANDALONE_SKIP_MARKERS.some(marker => prefix.includes(marker) || buf.includes(marker))
    },
    onRecord(entry) {
      const obs = extractCodexContextObservation(entry.record, entry.startOffset, {
        skipCompactedPayload: seenCompacted,
      })
      if (obs) {
        if (obs.compacted) seenCompacted = true
        tailObservations.push(obs)
      }
      return 'continue'
    },
  })
  return await buildCodexContextSources({
    filePath,
    reachedBeginning: scan.reachedBeginning,
    tailObservations,
  })
}
