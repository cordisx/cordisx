import type { AdbBounds, AdbUiNode } from './types.js'

const BOUNDS_RE = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/u

/** Aspect-fit rendered rectangle of the Android phone canvas inside the pane stage. */
export interface PhoneViewportRect {
  readonly offsetX: number
  readonly offsetY: number
  readonly renderWidth: number
  readonly renderHeight: number
  readonly scale: number
}

function unescapeXmlEntities(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/gu, (_, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
}

/**
 * Parse Android `uiautomator` bounds string (`"[x1,y1][x2,y2]"`) into `{ x, y, width, height }`.
 */
export function parseAndroidBounds(raw: string | undefined): AdbBounds | undefined {
  if (!raw) return undefined
  const match = BOUNDS_RE.exec(raw.trim())
  if (!match) return undefined
  const x1 = Number(match[1])
  const y1 = Number(match[2])
  const x2 = Number(match[3])
  const y2 = Number(match[4])
  if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
    return undefined
  }
  return {
    x: x1,
    y: y1,
    width: Math.max(0, x2 - x1),
    height: Math.max(0, y2 - y1),
  }
}

/**
 * Extract the `<hierarchy ...>...</hierarchy>` section from `uiautomator dump` output
 * (stripping any leading/trailing `UI hierchary dumped to: /dev/tty` banner text).
 */
export function extractHierarchyXml(raw: string): string | undefined {
  const start = raw.indexOf('<hierarchy')
  if (start < 0) return undefined
  const end = raw.lastIndexOf('</hierarchy>')
  if (end < start) return undefined
  return raw.slice(start, end + '</hierarchy>'.length)
}

/**
 * Parse Android `uiautomator` XML view hierarchy into flat structured `AdbUiNode` items
 * preserving exact nesting depth and pixel bounds.
 */
export function parseAndroidUiXml(rawXml: string): readonly AdbUiNode[] {
  const xml = extractHierarchyXml(rawXml) ?? rawXml
  const nodes: AdbUiNode[] = []
  const tokenRe = /<(\/?)node\b([^>]*?)(\/?)>/gu
  const attrRe = /([A-Za-z0-9:_-]+)="([^"]*)"/gu

  let depth = 0
  let seqIndex = 0
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(xml)) !== null) {
    const isClosing = match[1] === '/'
    const attrsRaw = match[2] ?? ''
    const isSelfClosing = match[3] === '/'

    if (isClosing) {
      depth = Math.max(0, depth - 1)
      continue
    }

    const attrs: Record<string, string> = {}
    let attrMatch: RegExpExecArray | null
    attrRe.lastIndex = 0
    while ((attrMatch = attrRe.exec(attrsRaw)) !== null) {
      attrs[attrMatch[1]!] = unescapeXmlEntities(attrMatch[2] ?? '')
    }

    const bounds = parseAndroidBounds(attrs.bounds)
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      nodes.push({
        index: seqIndex++,
        className: attrs.class ?? '',
        resourceId: attrs['resource-id'] ?? '',
        text: attrs.text ?? '',
        contentDesc: attrs['content-desc'] ?? '',
        packageName: attrs.package ?? '',
        clickable: attrs.clickable === 'true',
        enabled: attrs.enabled !== 'false',
        focused: attrs.focused === 'true',
        selected: attrs.selected === 'true',
        scrollable: attrs.scrollable === 'true',
        checkable: attrs.checkable === 'true',
        checked: attrs.checked === 'true',
        bounds,
        depth,
      })
    }

    if (!isSelfClosing) {
      depth += 1
    }
  }

  return nodes
}

/**
 * Spatial hit-test over Android `uiautomator` nodes at device pixel coordinate `(x, y)`.
 *
 * Selection rule:
 * 1. Candidate bounds must contain `(x, y)`.
 * 2. Prefer deepest node in the Android view hierarchy (`depth` descending).
 * 3. Tie-break by smallest bounding-box area (`width * height` ascending).
 * 4. Secondary tie-break: clickable/labeled widgets over bare containers, then later sibling order.
 */
export function hitTestAndroidUiNodes(
  nodes: readonly AdbUiNode[],
  x: number,
  y: number,
): AdbUiNode | undefined {
  let best: AdbUiNode | undefined
  let bestArea = Number.POSITIVE_INFINITY

  for (const node of nodes) {
    const { x: bx, y: by, width: bw, height: bh } = node.bounds
    if (bw <= 0 || bh <= 0) continue
    if (x < bx || x > bx + bw || y < by || y > by + bh) continue

    const area = bw * bh
    if (!best) {
      best = node
      bestArea = area
      continue
    }

    if (node.depth > best.depth) {
      best = node
      bestArea = area
      continue
    }

    if (node.depth === best.depth) {
      if (area < bestArea) {
        best = node
        bestArea = area
      } else if (area === bestArea) {
        const nodeScore = (node.clickable ? 2 : 0) + (node.resourceId || node.text || node.contentDesc ? 1 : 0)
        const bestScore = (best.clickable ? 2 : 0) + (best.resourceId || best.text || best.contentDesc ? 1 : 0)
        if (nodeScore > bestScore || (nodeScore === bestScore && node.index > best.index)) {
          best = node
          bestArea = area
        }
      }
    }
  }

  return best
}

/**
 * Compute centered phone-proportioned aspect-fit rectangle inside the pane stage.
 */
export function computePhoneViewportRect(
  stageWidth: number,
  stageHeight: number,
  screenWidth: number,
  screenHeight: number,
  padding = 18,
): PhoneViewportRect {
  const safeW = Math.max(1, stageWidth)
  const safeH = Math.max(1, stageHeight)
  const imgW = Math.max(1, screenWidth)
  const imgH = Math.max(1, screenHeight)
  const availW = Math.max(1, safeW - padding * 2)
  const availH = Math.max(1, safeH - padding * 2)
  const scale = Math.min(availW / imgW, availH / imgH)
  const renderWidth = Math.max(1, imgW * scale)
  const renderHeight = Math.max(1, imgH * scale)
  const offsetX = (safeW - renderWidth) / 2
  const offsetY = (safeH - renderHeight) / 2
  return { offsetX, offsetY, renderWidth, renderHeight, scale }
}

/** Map a stage-local pointer point `(localX, localY)` into Android device pixel coordinates. */
export function mapStagePointToDevice(
  localX: number,
  localY: number,
  viewport: PhoneViewportRect,
  screenWidth: number,
  screenHeight: number,
): { readonly x: number; readonly y: number; readonly inside: boolean } {
  const relX = localX - viewport.offsetX
  const relY = localY - viewport.offsetY
  const inside = relX >= 0 && relX <= viewport.renderWidth && relY >= 0 && relY <= viewport.renderHeight
  const clampedX = Math.max(0, Math.min(viewport.renderWidth, relX))
  const clampedY = Math.max(0, Math.min(viewport.renderHeight, relY))
  return {
    x: Math.round(Math.max(0, Math.min(screenWidth, clampedX / viewport.scale))),
    y: Math.round(Math.max(0, Math.min(screenHeight, clampedY / viewport.scale))),
    inside,
  }
}

/** Map an Android device-space bounding box into stage CSS coordinates. */
export function mapDeviceBoxToStage(box: AdbBounds, viewport: PhoneViewportRect): AdbBounds {
  return {
    x: Math.round(viewport.offsetX + box.x * viewport.scale),
    y: Math.round(viewport.offsetY + box.y * viewport.scale),
    width: Math.max(2, Math.round(box.width * viewport.scale)),
    height: Math.max(2, Math.round(box.height * viewport.scale)),
  }
}

/** Short class name helper (`android.widget.Button` -> `Button`). */
export function shortAndroidClassName(className: string): string {
  const trimmed = className.trim()
  if (!trimmed) return 'View'
  const dot = trimmed.lastIndexOf('.')
  return dot >= 0 && dot < trimmed.length - 1 ? trimmed.slice(dot + 1) : trimmed
}

/** Short resource-id helper (`com.example.app:id/btn_submit` -> `id/btn_submit`). */
export function shortAndroidResourceId(resourceId: string): string {
  const trimmed = resourceId.trim()
  if (!trimmed) return ''
  const colon = trimmed.indexOf(':id/')
  return colon >= 0 ? trimmed.slice(colon + 1) : trimmed
}

/** Structured selector string for review comments (`resource-id` preferred, else class + index). */
export function formatAndroidWidgetSelector(node: AdbUiNode): string {
  if (node.resourceId) {
    return `${shortAndroidClassName(node.className)}#${node.resourceId}`
  }
  return `${node.className || 'android.view.View'}[${node.index}]`
}

/** Structured hover badge parts so selector text truncates without clipping dimensions. */
export function formatAndroidWidgetBadgeParts(node: AdbUiNode): { readonly label: string; readonly size: string } {
  const cls = shortAndroidClassName(node.className)
  const idPart = shortAndroidResourceId(node.resourceId)
  const textPart = (node.text || node.contentDesc).trim()
  const parts = [cls]
  if (idPart) parts.push(idPart)
  else if (textPart) parts.push(`"${textPart.slice(0, 24)}"`)
  return {
    label: parts.join(' · '),
    size: `${node.bounds.width}×${node.bounds.height}`,
  }
}

/** Compact floating hover badge label (`Button · id/submit · 320×96`). */
export function formatAndroidWidgetBadge(node: AdbUiNode): string {
  const { label, size } = formatAndroidWidgetBadgeParts(node)
  return `${label} · ${size}`
}

/** Human-readable target label for submitted review comments. */
export function formatAndroidWidgetTargetLabel(node: AdbUiNode): string {
  const cls = shortAndroidClassName(node.className)
  const label = (node.text || node.contentDesc || shortAndroidResourceId(node.resourceId)).trim()
  return label ? `${cls} "${label.slice(0, 48)}"` : `${cls} #${node.index}`
}

/** Structured XML-style widget snippet included in `ConversationPaneReviewComment.domSnippet`. */
export function formatAndroidWidgetSnippet(node: AdbUiNode): string {
  const attrs: string[] = []
  if (node.className) attrs.push(`class="${node.className}"`)
  if (node.resourceId) attrs.push(`resource-id="${node.resourceId}"`)
  if (node.text) attrs.push(`text="${node.text.slice(0, 120)}"`)
  if (node.contentDesc) attrs.push(`content-desc="${node.contentDesc.slice(0, 120)}"`)
  if (node.packageName) attrs.push(`package="${node.packageName}"`)
  attrs.push(`clickable="${String(node.clickable)}"`)
  attrs.push(
    `bounds="[${node.bounds.x},${node.bounds.y}][${node.bounds.x + node.bounds.width},${
      node.bounds.y + node.bounds.height
    }]"`,
  )
  return `<node ${attrs.join(' ')} />`
}
