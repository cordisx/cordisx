import type { CuaAxNode, CuaBounds, CuaWindowSnapshot } from './types.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  return undefined
}

/** Extract a `{ x, y, width, height }` box from `bounds`, `frame` (`{x,y,w,h}`), or `rect`. */
export function parseRawBounds(raw: unknown): CuaBounds | undefined {
  if (!isRecord(raw)) return undefined
  const x = asFiniteNumber(raw.x ?? raw.left)
  const y = asFiniteNumber(raw.y ?? raw.top)
  const width = asFiniteNumber(raw.width ?? raw.w)
  const height = asFiniteNumber(raw.height ?? raw.h)
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    return undefined
  }
  return { x, y, width, height }
}

interface RawAxNodeEntry {
  readonly elementIndex: number
  readonly role: string
  readonly title: string
  readonly value?: string | undefined
  readonly bounds: CuaBounds
  readonly depth: number
  readonly parentIndex?: number | undefined
  readonly actions?: readonly string[] | undefined
}

function extractRawAxEntry(
  raw: Record<string, unknown>,
  fallbackIndex: number,
  fallbackDepth: number,
  fallbackParentIndex?: number,
): RawAxNodeEntry | undefined {
  const bounds = parseRawBounds(raw.bounds ?? raw.frame ?? raw.rect)
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return undefined

  const indexCandidate = asFiniteNumber(raw.element_index ?? raw.elementIndex ?? raw.index ?? raw.id)
  const elementIndex = indexCandidate !== undefined && Number.isInteger(indexCandidate) && indexCandidate >= 0
    ? indexCandidate
    : fallbackIndex

  const role = asNonEmptyString(raw.role ?? raw.axRole ?? raw.type) ?? 'AXElement'
  const title = asNonEmptyString(raw.title ?? raw.label ?? raw.name ?? raw.description ?? raw.placeholder) ?? ''
  const value = asNonEmptyString(raw.value ?? raw.text)
  const depthCandidate = asFiniteNumber(raw.depth)
  const depth = depthCandidate !== undefined && depthCandidate >= 0 ? Math.floor(depthCandidate) : fallbackDepth
  const parentCandidate = asFiniteNumber(raw.parent_index ?? raw.parentIndex)
  const parentIndex = parentCandidate !== undefined && Number.isInteger(parentCandidate)
    ? parentCandidate
    : fallbackParentIndex
  const actions = Array.isArray(raw.actions)
    ? raw.actions.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined

  return {
    elementIndex,
    role,
    title,
    ...(value !== undefined ? { value } : {}),
    bounds,
    depth,
    ...(parentIndex !== undefined ? { parentIndex } : {}),
    ...(actions && actions.length > 0 ? { actions } : {}),
  }
}

function collectNestedAxNodes(
  rawNode: unknown,
  depth: number,
  parentIndex: number | undefined,
  out: RawAxNodeEntry[],
  counter: { next: number },
): void {
  if (!isRecord(rawNode)) return
  const entry = extractRawAxEntry(rawNode, counter.next, depth, parentIndex)
  const currentIndex = entry ? entry.elementIndex : parentIndex
  if (entry) {
    counter.next = Math.max(counter.next + 1, entry.elementIndex + 1)
    out.push(entry)
  }
  const children = rawNode.children ?? rawNode.elements ?? rawNode.nodes
  if (Array.isArray(children)) {
    for (const child of children) {
      collectNestedAxNodes(child, depth + 1, currentIndex, out, counter)
    }
  }
}

/**
 * Fallback parser for `tree_markdown` lines carrying optional inline frame metadata, e.g.:
 * `  [14] AXButton "Reply" (x=40, y=80, w=96, h=32)` or `  [14] AXButton "Reply" frame=(40,80,96,32)`.
 */
function parseAxNodesFromMarkdown(markdown: string): RawAxNodeEntry[] {
  const results: RawAxNodeEntry[] = []
  const lines = markdown.split(/\r?\n/u)
  const lineRe = /^(\s*)\[(?:element_index\s+)?(\d+)\]\s+([A-Za-z0-9_.:-]+)(?:\s+"([^"]*)")?(.*)$/u
  const keyedBoundsRe =
    /x\s*[:=]\s*(-?\d+(?:\.\d+)?)[,\s]+y\s*[:=]\s*(-?\d+(?:\.\d+)?)[,\s]+(?:w|width)\s*[:=]\s*(\d+(?:\.\d+)?)[,\s]+(?:h|height)\s*[:=]\s*(\d+(?:\.\d+)?)/iu
  const tupleBoundsRe =
    /(?:frame|bounds)\s*[:=]\s*\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)/iu

  for (const line of lines) {
    const match = lineRe.exec(line)
    if (!match) continue
    const indent = match[1] ?? ''
    const elementIndex = Number.parseInt(match[2]!, 10)
    const role = match[3] ?? 'AXElement'
    const title = (match[4] ?? '').trim()
    const rest = match[5] ?? ''
    const boundsMatch = keyedBoundsRe.exec(rest) ?? tupleBoundsRe.exec(rest)
    if (!boundsMatch) continue
    const bounds: CuaBounds = {
      x: Number.parseFloat(boundsMatch[1]!),
      y: Number.parseFloat(boundsMatch[2]!),
      width: Number.parseFloat(boundsMatch[3]!),
      height: Number.parseFloat(boundsMatch[4]!),
    }
    if (bounds.width <= 0 || bounds.height <= 0) continue
    results.push({
      elementIndex,
      role,
      title,
      bounds,
      depth: Math.floor(indent.length / 2),
    })
  }
  return results
}

function collectRawAxNodes(payload: unknown): RawAxNodeEntry[] {
  const out: RawAxNodeEntry[] = []
  const counter = { next: 0 }

  if (Array.isArray(payload)) {
    for (const item of payload) {
      collectNestedAxNodes(item, 0, undefined, out, counter)
    }
    return out
  }
  if (!isRecord(payload)) return out

  const structured = isRecord(payload.structuredContent) ? payload.structuredContent : undefined
  const arrayCandidate = structured?.elements
    ?? payload.elements
    ?? payload.nodes
    ?? payload.ax_nodes
    ?? payload.accessibility_nodes

  if (Array.isArray(arrayCandidate)) {
    for (const item of arrayCandidate) {
      collectNestedAxNodes(item, 0, undefined, out, counter)
    }
  } else {
    const rootCandidate = structured?.tree ?? payload.tree ?? payload.root ?? payload.ax_tree
    if (Array.isArray(rootCandidate)) {
      for (const item of rootCandidate) {
        collectNestedAxNodes(item, 0, undefined, out, counter)
      }
    } else if (isRecord(rootCandidate)) {
      collectNestedAxNodes(rootCandidate, 0, undefined, out, counter)
    }
  }

  if (out.length === 0) {
    const markdown = asNonEmptyString(structured?.tree_markdown ?? payload.tree_markdown)
    if (markdown) {
      return parseAxNodesFromMarkdown(markdown)
    }
  }

  return out
}

export interface NormalizeAxBoundsOptions {
  readonly windowBounds?: CuaBounds | undefined
  readonly screenshotWidth: number
  readonly screenshotHeight: number
  readonly scaleFactor?: number | undefined
  /**
   * When true, forces subtracting `windowBounds.x/y`. When omitted, auto-detects
   * whether node coordinates are screen-absolute or already window-local.
   */
  readonly screenAbsolute?: boolean | undefined
}

/**
 * Determine whether raw AX coordinates appear to be screen-absolute (offset by `windowBounds.x/y`)
 * rather than already window-local.
 */
export function detectScreenAbsoluteCoords(
  rawNodes: readonly Pick<RawAxNodeEntry, 'bounds'>[],
  windowBounds?: CuaBounds,
): boolean {
  if (!windowBounds) return false
  if (Math.abs(windowBounds.x) < 1 && Math.abs(windowBounds.y) < 1) return false
  if (rawNodes.length === 0) return false

  let localMatches = 0
  let absoluteMatches = 0
  const tol = 8

  for (const node of rawNodes) {
    const b = node.bounds
    const fitsLocal = b.x >= -tol
      && b.y >= -tol
      && b.x + b.width <= windowBounds.width + tol
      && b.y + b.height <= windowBounds.height + tol
    const fitsAbs = b.x >= windowBounds.x - tol
      && b.y >= windowBounds.y - tol
      && b.x + b.width <= windowBounds.x + windowBounds.width + tol
      && b.y + b.height <= windowBounds.y + windowBounds.height + tol

    if (fitsLocal && !fitsAbs) localMatches++
    else if (fitsAbs && !fitsLocal) absoluteMatches++
  }

  if (absoluteMatches > localMatches) return true
  if (localMatches > absoluteMatches) return false

  // Tie-breaker: if every node starts at or past window origin when origin is positive, treat as screen-absolute.
  if (windowBounds.x >= 20 || windowBounds.y >= 20) {
    const allAtOrPastOrigin = rawNodes.every(
      n => n.bounds.x >= windowBounds.x - tol && n.bounds.y >= windowBounds.y - tol,
    )
    if (allAtOrPastOrigin) return true
  }
  return false
}

/**
 * Normalize a single AX node's bounds into window screenshot pixel space `[0..screenshotWidth] × [0..screenshotHeight]`.
 * Returns `undefined` when the resulting box lies completely outside the screenshot or has zero visible area.
 */
export function normalizeAxBounds(
  rawBounds: CuaBounds,
  options: NormalizeAxBoundsOptions,
): CuaBounds | undefined {
  const { windowBounds, screenshotWidth, screenshotHeight, screenAbsolute = false } = options
  if (screenshotWidth <= 0 || screenshotHeight <= 0) return undefined
  if (rawBounds.width <= 0 || rawBounds.height <= 0) return undefined

  const originX = screenAbsolute && windowBounds ? windowBounds.x : 0
  const originY = screenAbsolute && windowBounds ? windowBounds.y : 0

  const relX = rawBounds.x - originX
  const relY = rawBounds.y - originY

  let scaleX = 1
  let scaleY = 1
  if (windowBounds && windowBounds.width > 0 && windowBounds.height > 0) {
    scaleX = screenshotWidth / windowBounds.width
    scaleY = screenshotHeight / windowBounds.height
  } else if (options.scaleFactor && options.scaleFactor > 0) {
    scaleX = options.scaleFactor
    scaleY = options.scaleFactor
  }

  const x1 = Math.max(0, Math.min(screenshotWidth, relX * scaleX))
  const y1 = Math.max(0, Math.min(screenshotHeight, relY * scaleY))
  const x2 = Math.max(0, Math.min(screenshotWidth, (relX + rawBounds.width) * scaleX))
  const y2 = Math.max(0, Math.min(screenshotHeight, (relY + rawBounds.height) * scaleY))

  const width = Math.round(x2 - x1)
  const height = Math.round(y2 - y1)
  if (width < 1 || height < 1) return undefined

  return {
    x: Math.round(x1),
    y: Math.round(y1),
    width,
    height,
  }
}

/**
 * Parse and normalize accessibility nodes from a raw `cua-driver` `get_window_state` payload.
 */
export function parseCuaAxNodes(
  payload: unknown,
  options: {
    readonly windowBounds?: CuaBounds | undefined
    readonly screenshotWidth: number
    readonly screenshotHeight: number
    readonly scaleFactor?: number | undefined
    readonly screenAbsolute?: boolean | undefined
  },
): readonly CuaAxNode[] {
  const rawNodes = collectRawAxNodes(payload)
  if (rawNodes.length === 0) return []

  const screenAbsolute = options.screenAbsolute ?? detectScreenAbsoluteCoords(rawNodes, options.windowBounds)
  const normalized: CuaAxNode[] = []

  for (const raw of rawNodes) {
    const normalizedBounds = normalizeAxBounds(raw.bounds, {
      windowBounds: options.windowBounds,
      screenshotWidth: options.screenshotWidth,
      screenshotHeight: options.screenshotHeight,
      scaleFactor: options.scaleFactor,
      screenAbsolute,
    })
    if (!normalizedBounds) continue
    // Drop virtualized/collapsed off-viewport rows (`h:1` or `w:1` sentinel rows).
    if (normalizedBounds.width <= 1 && normalizedBounds.height <= 1) continue
    normalized.push({
      elementIndex: raw.elementIndex,
      role: raw.role,
      title: raw.title,
      ...(raw.value !== undefined ? { value: raw.value } : {}),
      bounds: raw.bounds,
      normalizedBounds,
      depth: raw.depth,
      ...(raw.parentIndex !== undefined ? { parentIndex: raw.parentIndex } : {}),
      ...(raw.actions ? { actions: raw.actions } : {}),
    })
  }

  return normalized
}

/** Extract a data URL (`data:image/...;base64,...`) from any `cua-driver` screenshot / snapshot payload. */
export function extractScreenshotDataUrl(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined

  const structured = isRecord(payload.structuredContent) ? payload.structuredContent : undefined
  const directCandidates = [
    payload.screenshot_data_url,
    payload.screenshotDataUrl,
    payload.dataUrl,
    payload.data_url,
    structured?.screenshot_data_url,
    structured?.dataUrl,
  ]
  for (const candidate of directCandidates) {
    if (typeof candidate === 'string' && candidate.startsWith('data:image/')) {
      return candidate
    }
  }

  const base64Candidates = [
    payload.screenshot_base64,
    payload.screenshotBase64,
    payload.image_base64,
    payload.imageBase64,
    payload.screenshot,
    payload.image,
    payload.data,
    structured?.screenshot_base64,
    structured?.screenshot,
  ]
  const mime = asNonEmptyString(payload.mimeType ?? payload.mime_type ?? payload.format)
  const mimeType = mime?.startsWith('image/')
    ? mime
    : mime === 'jpeg' || mime === 'jpg'
    ? 'image/jpeg'
    : mime === 'webp'
    ? 'image/webp'
    : 'image/png'

  for (const candidate of base64Candidates) {
    if (typeof candidate !== 'string' || candidate.trim().length === 0) continue
    const trimmed = candidate.trim()
    if (trimmed.startsWith('data:image/')) return trimmed
    if (/^[A-Za-z0-9+/=\r\n]+$/u.test(trimmed) && trimmed.length >= 16) {
      return `data:${mimeType};base64,${trimmed.replace(/\s+/gu, '')}`
    }
  }

  if (Array.isArray(payload.content)) {
    for (const block of payload.content) {
      if (!isRecord(block) || block.type !== 'image') continue
      const data = asNonEmptyString(block.data)
      if (!data) continue
      const blockMime = asNonEmptyString(block.mimeType ?? block.mime_type) ?? 'image/png'
      return data.startsWith('data:image/') ? data : `data:${blockMime};base64,${data}`
    }
  }

  return undefined
}

/**
 * Parse a complete `get_window_state` response into a `CuaWindowSnapshot`.
 */
export function parseCuaWindowState(
  payload: unknown,
  input: {
    readonly pid: number
    readonly windowId: number
    readonly fallbackWindowBounds?: CuaBounds | undefined
    readonly nowMs?: number | undefined
  },
): CuaWindowSnapshot {
  const rec = isRecord(payload) ? payload : {}
  const structured = isRecord(rec.structuredContent) ? rec.structuredContent : undefined
  const windowBounds = parseRawBounds(
    structured?.window_bounds
      ?? structured?.bounds
      ?? rec.window_bounds
      ?? rec.windowBounds
      ?? rec.bounds,
  ) ?? input.fallbackWindowBounds

  const scaleFactor = asFiniteNumber(
    structured?.screenshot_scale_factor ?? rec.screenshot_scale_factor ?? rec.scaleFactor,
  ) ?? 1

  const screenshotWidth = asFiniteNumber(
    structured?.screenshot_width ?? rec.screenshot_width ?? rec.screenshotWidth ?? rec.width,
  ) ?? (windowBounds ? Math.max(1, Math.round(windowBounds.width * scaleFactor)) : 1280)

  const screenshotHeight = asFiniteNumber(
    structured?.screenshot_height ?? rec.screenshot_height ?? rec.screenshotHeight ?? rec.height,
  ) ?? (windowBounds ? Math.max(1, Math.round(windowBounds.height * scaleFactor)) : 800)

  const screenshotDataUrl = extractScreenshotDataUrl(payload)
  const nodes = parseCuaAxNodes(payload, {
    windowBounds,
    screenshotWidth,
    screenshotHeight,
    scaleFactor,
  })
  const treeMarkdown = asNonEmptyString(structured?.tree_markdown ?? rec.tree_markdown)
  const degraded = Boolean(structured?.degraded ?? rec.degraded)

  return {
    pid: input.pid,
    windowId: input.windowId,
    ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
    screenshotWidth,
    screenshotHeight,
    scaleFactor,
    ...(windowBounds ? { windowBounds } : {}),
    nodes,
    ...(treeMarkdown ? { treeMarkdown } : {}),
    ...(degraded ? { degraded } : {}),
    capturedAtMs: input.nowMs ?? Date.now(),
  }
}

/**
 * Spatial hit-test in normalized window screenshot coordinates `(x, y)`.
 *
 * Finds the deepest enclosing native UI control; breaks ties by smallest bounding-box
 * area (so specific buttons/inputs beat enclosing groups/scroll areas), then highest `elementIndex`.
 */
export function hitTestAxNodes(
  nodes: readonly CuaAxNode[],
  x: number,
  y: number,
): CuaAxNode | undefined {
  if (!Number.isFinite(x) || !Number.isFinite(y) || nodes.length === 0) return undefined

  let best: CuaAxNode | undefined
  let bestArea = Number.POSITIVE_INFINITY

  for (const node of nodes) {
    const b = node.normalizedBounds
    if (b.width <= 0 || b.height <= 0) continue
    if (x < b.x || y < b.y || x > b.x + b.width || y > b.y + b.height) continue

    const area = b.width * b.height
    if (!best) {
      best = node
      bestArea = area
      continue
    }

    if (node.depth > best.depth) {
      best = node
      bestArea = area
    } else if (node.depth === best.depth) {
      if (area < bestArea || (area === bestArea && node.elementIndex > best.elementIndex)) {
        best = node
        bestArea = area
      }
    }
  }

  return best
}

/** Aspect-fit rendered image rectangle inside a stage container (`ResizeObserver` box). */
export interface CanvasViewportRect {
  readonly offsetX: number
  readonly offsetY: number
  readonly renderWidth: number
  readonly renderHeight: number
  readonly scale: number
}

/**
 * Compute crisp aspect-fit placement of a screenshot (`imageWidth × imageHeight`)
 * centered inside a stage (`stageWidth × stageHeight`).
 */
export function computeCanvasViewportRect(
  stageWidth: number,
  stageHeight: number,
  imageWidth: number,
  imageHeight: number,
): CanvasViewportRect {
  if (stageWidth <= 0 || stageHeight <= 0 || imageWidth <= 0 || imageHeight <= 0) {
    return {
      offsetX: 0,
      offsetY: 0,
      renderWidth: Math.max(0, stageWidth),
      renderHeight: Math.max(0, stageHeight),
      scale: 1,
    }
  }
  const scale = Math.min(stageWidth / imageWidth, stageHeight / imageHeight)
  const renderWidth = imageWidth * scale
  const renderHeight = imageHeight * scale
  const offsetX = (stageWidth - renderWidth) / 2
  const offsetY = (stageHeight - renderHeight) / 2
  return { offsetX, offsetY, renderWidth, renderHeight, scale }
}

/** Map a stage-local pointer `(localX, localY)` into screenshot coordinates `(x, y)` + inside-image flag. */
export function mapStagePointToScreenshot(
  localX: number,
  localY: number,
  viewport: CanvasViewportRect,
  imageWidth: number,
  imageHeight: number,
): { readonly x: number; readonly y: number; readonly inside: boolean } {
  const inside = localX >= viewport.offsetX
    && localY >= viewport.offsetY
    && localX <= viewport.offsetX + viewport.renderWidth
    && localY <= viewport.offsetY + viewport.renderHeight

  const scale = viewport.scale > 0 ? viewport.scale : 1
  const rawX = (localX - viewport.offsetX) / scale
  const rawY = (localY - viewport.offsetY) / scale

  return {
    x: Math.round(Math.max(0, Math.min(imageWidth, rawX))),
    y: Math.round(Math.max(0, Math.min(imageHeight, rawY))),
    inside,
  }
}

/** Map a screenshot-space bounding box into stage-local CSS pixels aligned over the rendered canvas. */
export function mapScreenshotBoxToStage(
  box: CuaBounds,
  viewport: CanvasViewportRect,
): CuaBounds {
  const scale = viewport.scale > 0 ? viewport.scale : 1
  return {
    x: Math.round(viewport.offsetX + box.x * scale),
    y: Math.round(viewport.offsetY + box.y * scale),
    width: Math.max(6, Math.round(box.width * scale)),
    height: Math.max(6, Math.round(box.height * scale)),
  }
}

/** Structured highlight badge parts so selector text truncates without clipping dimensions. */
export function formatAxBadgeParts(node: CuaAxNode): { readonly label: string; readonly size: string } {
  const parts: string[] = [node.role]
  if (node.title) {
    parts.push(node.title.length > 28 ? `${node.title.slice(0, 27)}…` : node.title)
  }
  parts.push(`#${node.elementIndex}`)
  return {
    label: parts.join(' · '),
    size: `${node.normalizedBounds.width}×${node.normalizedBounds.height}`,
  }
}

/** Compact highlight badge text: `role · title · #element_index · W×H`. */
export function formatAxBadge(node: CuaAxNode): string {
  const { label, size } = formatAxBadgeParts(node)
  return `${label} · ${size}`
}

/** Concise `targetLabel` submitted with structured review comments. */
export function formatAxTargetLabel(node: CuaAxNode): string {
  return node.title ? `${node.role} "${node.title}" (#${node.elementIndex})` : `${node.role} (#${node.elementIndex})`
}

/** Concise `domSnippet` describing a native AX control for the AI agent. */
export function formatAxDomSnippet(node: CuaAxNode): string {
  const attrs: string[] = [`index="${node.elementIndex}"`]
  if (node.title) attrs.push(`title="${node.title}"`)
  if (node.value !== undefined) attrs.push(`value="${node.value}"`)
  return `<${node.role} ${attrs.join(' ')} />`
}
