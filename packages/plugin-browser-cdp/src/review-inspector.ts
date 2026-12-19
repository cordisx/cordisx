import type { CdpClient } from './cdp-client.js'
import type { BrowserInspectResult, BrowserLightInteractAction, BrowserScreenshotResult, ViewportBox } from './types.js'

const KEY_STYLE_ALLOWLIST = new Set([
  'display',
  'position',
  'color',
  'background-color',
  'font-size',
  'font-weight',
  'font-family',
  'line-height',
  'padding',
  'margin',
  'border-radius',
  'border',
  'opacity',
  'z-index',
])

export interface ResolvedKeyboardDispatch {
  readonly key: string
  readonly code: string
  readonly keyCode: number
  readonly modifiers: number
  readonly text?: string | undefined
  readonly commands?: readonly string[] | undefined
}

const KEY_DEFINITIONS: Readonly<
  Record<string, { readonly key: string; readonly code: string; readonly keyCode: number }>
> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
}

const SHORTCUT_KEY_DEFINITIONS: Readonly<
  Record<
    string,
    {
      readonly code: string
      readonly keyCode: number
      readonly command: string
      readonly shiftCommand?: string | undefined
    }
  >
> = {
  a: { code: 'KeyA', keyCode: 65, command: 'selectAll' },
  z: { code: 'KeyZ', keyCode: 90, command: 'undo', shiftCommand: 'redo' },
  y: { code: 'KeyY', keyCode: 89, command: 'redo' },
  x: { code: 'KeyX', keyCode: 88, command: 'cut' },
  c: { code: 'KeyC', keyCode: 67, command: 'copy' },
  v: { code: 'KeyV', keyCode: 86, command: 'paste' },
}

const MODIFIER_ALT = 1
const MODIFIER_CTRL = 2
const MODIFIER_META = 4
const MODIFIER_SHIFT = 8

/**
 * Resolve a keyboard action (`pressKey` / WS `{ type: 'key' }`) into safe CDP `Input.dispatchKeyEvent`
 * parameters, supporting navigation/editing keys, modifier bitmasks (`1=Alt, 2=Ctrl, 4=Meta, 8=Shift`),
 * and standard editing shortcuts (`Cmd/Ctrl+A/Z/Shift+Z/Y/X/C/V`).
 */
export function resolveKeyboardDispatch(input: {
  readonly key: string
  readonly code?: string | undefined
  readonly keyCode?: number | undefined
  readonly modifiers?: number | undefined
  readonly text?: string | undefined
}): ResolvedKeyboardDispatch | undefined {
  if (typeof input.key !== 'string' || !input.key) return undefined
  const modifiers = typeof input.modifiers === 'number' && Number.isFinite(input.modifiers)
    ? Math.trunc(input.modifiers) & 0x0f
    : 0
  const hasPrimaryModifier = (modifiers & (MODIFIER_CTRL | MODIFIER_META)) !== 0
  const hasAlt = (modifiers & MODIFIER_ALT) !== 0
  const hasShift = (modifiers & MODIFIER_SHIFT) !== 0

  const named = KEY_DEFINITIONS[input.key]
  if (named) {
    const safeCode = typeof input.code === 'string' && /^[A-Za-z0-9]{1,32}$/u.test(input.code)
      ? input.code
      : named.code
    const safeKeyCode = typeof input.keyCode === 'number' && Number.isFinite(input.keyCode) && input.keyCode > 0
      ? Math.round(input.keyCode)
      : named.keyCode
    const enterText = named.key === 'Enter' && !hasPrimaryModifier && !hasAlt
      ? (typeof input.text === 'string' && input.text.length > 0 && input.text.length <= 4 ? input.text : '\r')
      : undefined
    return {
      key: named.key,
      code: safeCode,
      keyCode: safeKeyCode,
      modifiers,
      ...(enterText ? { text: enterText } : {}),
    }
  }

  if (hasPrimaryModifier && !hasAlt && input.key.length === 1) {
    const shortcut = SHORTCUT_KEY_DEFINITIONS[input.key.toLowerCase()]
    if (shortcut) {
      const command = hasShift ? shortcut.shiftCommand : shortcut.command
      if (!command) return undefined
      const safeCode = typeof input.code === 'string' && /^[A-Za-z0-9]{1,32}$/u.test(input.code)
        ? input.code
        : shortcut.code
      return {
        key: input.key,
        code: safeCode,
        keyCode: shortcut.keyCode,
        modifiers,
        commands: [command],
      }
    }
  }

  return undefined
}

interface DescribedNodeWire {
  readonly nodeId?: number | undefined
  readonly backendNodeId?: number | undefined
  readonly nodeName?: string | undefined
  readonly localName?: string | undefined
  readonly nodeValue?: string | undefined
  readonly attributes?: readonly string[] | undefined
  readonly children?: readonly DescribedNodeWire[] | undefined
}

interface ComputedStyleWire {
  readonly name?: string | undefined
  readonly value?: string | undefined
}

function parseAttributes(attrs: readonly string[] | undefined): Readonly<Record<string, string>> {
  const out: Record<string, string> = {}
  if (!Array.isArray(attrs)) return out
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    const key = attrs[i]
    const value = attrs[i + 1]
    if (typeof key === 'string' && typeof value === 'string') {
      out[key] = value
    }
  }
  return out
}

function extractTextSnippet(node: DescribedNodeWire | undefined, maxLength = 160): string {
  if (!node) return ''
  const parts: string[] = []
  const visit = (current: DescribedNodeWire) => {
    if (parts.join(' ').length >= maxLength) return
    if (current.nodeName === '#text' && typeof current.nodeValue === 'string') {
      const trimmed = current.nodeValue.trim()
      if (trimmed) parts.push(trimmed)
    }
    if (Array.isArray(current.children)) {
      for (const child of current.children) {
        visit(child)
      }
    }
  }
  visit(node)
  const joined = parts.join(' ').replace(/\s+/gu, ' ').trim()
  return joined.length > maxLength ? `${joined.slice(0, maxLength - 1)}…` : joined
}

function buildReadableSelector(tagName: string, attrs: Readonly<Record<string, string>>): string {
  const tag = tagName.toLowerCase() || 'div'
  if (attrs.id) {
    return `${tag}#${attrs.id}`
  }
  const testId = attrs['data-testid'] ?? attrs['data-test-id']
  if (testId) {
    return `${tag}[data-testid="${testId}"]`
  }
  if (attrs.class) {
    const classes = attrs.class
      .trim()
      .split(/\s+/u)
      .filter(Boolean)
      .slice(0, 3)
    if (classes.length > 0) {
      return `${tag}.${classes.join('.')}`
    }
  }
  if (attrs['aria-label']) {
    return `${tag}[aria-label="${attrs['aria-label'].slice(0, 48)}"]`
  }
  return tag
}

function quadToBox(quad: readonly number[] | undefined, fallbackX: number, fallbackY: number): ViewportBox {
  if (!Array.isArray(quad) || quad.length < 8) {
    return { x: Math.round(fallbackX), y: Math.round(fallbackY), width: 0, height: 0 }
  }
  const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!]
  const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!]
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  return {
    x: Math.round(minX),
    y: Math.round(minY),
    width: Math.max(0, Math.round(maxX - minX)),
    height: Math.max(0, Math.round(maxY - minY)),
  }
}

/**
 * Inspect the DOM node at viewport coordinates `(x, y)` via CDP:
 * `DOM.getDocument` -> `DOM.getNodeForLocation` -> `DOM.describeNode` +
 * `DOM.getBoxModel` + `CSS.getComputedStyleForNode`.
 */
export async function inspectPoint(
  cdp: CdpClient,
  targetId: string,
  x: number,
  y: number,
): Promise<BrowserInspectResult> {
  const cdpSessionId = await cdp.attachToTarget(targetId)
  const px = Math.max(0, Math.round(x))
  const py = Math.max(0, Math.round(y))

  await cdp.send('DOM.enable', {}, cdpSessionId).catch(() => {})
  await cdp.send('CSS.enable', {}, cdpSessionId).catch(() => {})
  await cdp.send('DOM.getDocument', { depth: 0, pierce: true }, cdpSessionId)

  const located = await cdp.send<{ nodeId?: number; backendNodeId?: number }>(
    'DOM.getNodeForLocation',
    { x: px, y: py, includeUserAgentShadowDOM: false, ignorePointerEventsNone: false },
    cdpSessionId,
  )

  const nodeId = typeof located.nodeId === 'number' && located.nodeId > 0 ? located.nodeId : undefined
  const backendNodeId = typeof located.backendNodeId === 'number' && located.backendNodeId > 0
    ? located.backendNodeId
    : undefined

  if (nodeId === undefined && backendNodeId === undefined) {
    return {
      tagName: 'document',
      selector: 'document',
      textSnippet: '',
      box: { x: px, y: py, width: 0, height: 0 },
      keyStyles: {},
    }
  }

  const nodeLookup = nodeId !== undefined ? { nodeId } : { backendNodeId }
  const described = await cdp.send<{ node?: DescribedNodeWire }>(
    'DOM.describeNode',
    { ...nodeLookup, depth: 2, pierce: true },
    cdpSessionId,
  )
  const node = described.node
  const tagName = (node?.localName || node?.nodeName || 'div').toLowerCase()
  const attrs = parseAttributes(node?.attributes)
  const selector = buildReadableSelector(tagName, attrs)
  const textSnippet = extractTextSnippet(node)

  const boxModel = await cdp
    .send<{ model?: { border?: readonly number[]; content?: readonly number[] } }>(
      'DOM.getBoxModel',
      nodeLookup,
      cdpSessionId,
    )
    .catch(() => ({ model: undefined }))
  const box = quadToBox(boxModel.model?.border ?? boxModel.model?.content, px, py)

  const keyStyles: Record<string, string> = {}
  let effectiveNodeId = nodeId ?? node?.nodeId
  if ((effectiveNodeId === undefined || effectiveNodeId <= 0) && backendNodeId !== undefined) {
    const pushed = await cdp
      .send<{ nodeIds?: readonly number[] }>(
        'DOM.pushNodesByBackendIdsToFrontend',
        { backendNodeIds: [backendNodeId] },
        cdpSessionId,
      )
      .catch(() => ({ nodeIds: undefined }))
    effectiveNodeId = pushed.nodeIds?.[0]
  }
  if (effectiveNodeId !== undefined && effectiveNodeId > 0) {
    const computed = await cdp
      .send<{ computedStyle?: readonly ComputedStyleWire[] }>(
        'CSS.getComputedStyleForNode',
        { nodeId: effectiveNodeId },
        cdpSessionId,
      )
      .catch(() => ({ computedStyle: undefined }))
    for (const style of computed.computedStyle ?? []) {
      if (style.name && style.value && KEY_STYLE_ALLOWLIST.has(style.name)) {
        keyStyles[style.name] = style.value
      }
    }
  }

  const targets = await cdp.listTargets(targetId).catch(() => [])
  const currentTarget = targets.find(t => t.targetId === targetId)

  return {
    tagName,
    id: attrs.id || undefined,
    className: attrs.class || undefined,
    selector,
    textSnippet,
    box,
    keyStyles,
    sourceUrl: currentTarget?.url,
    pageTitle: currentTarget?.title,
  }
}

/**
 * Capture a full viewport or clipped region screenshot via `Page.captureScreenshot`
 * for visual review comment evidence.
 */
export async function captureAnnotatedRegion(
  cdp: CdpClient,
  targetId: string,
  options: {
    readonly box?: ViewportBox | undefined
    readonly format?: 'jpeg' | 'png' | 'webp' | undefined
    readonly quality?: number | undefined
    readonly padding?: number | undefined
  } = {},
): Promise<BrowserScreenshotResult> {
  const cdpSessionId = await cdp.attachToTarget(targetId)
  const format = options.format ?? 'png'
  const padding = options.padding ?? 8

  let clip: ViewportBox | undefined
  const params: Record<string, unknown> = { format }
  if (format !== 'png') {
    params.quality = options.quality ?? 85
  }

  if (options.box && options.box.width > 0 && options.box.height > 0) {
    clip = {
      x: Math.max(0, Math.round(options.box.x - padding)),
      y: Math.max(0, Math.round(options.box.y - padding)),
      width: Math.max(1, Math.round(options.box.width + padding * 2)),
      height: Math.max(1, Math.round(options.box.height + padding * 2)),
    }
    params.clip = { ...clip, scale: 1 }
  }

  const result = await cdp.send<{ data?: string }>('Page.captureScreenshot', params, cdpSessionId)
  if (typeof result.data !== 'string' || !result.data) {
    throw new Error('CDP Page.captureScreenshot returned empty image data')
  }

  return {
    format,
    dataUrl: `data:image/${format};base64,${result.data}`,
    width: clip?.width,
    height: clip?.height,
    clip,
  }
}

/**
 * Light Interaction engine: click, hover, scroll, simple navigation keys, and `Input.insertText`.
 */
export async function performLightInteraction(
  cdp: CdpClient,
  targetId: string,
  action: BrowserLightInteractAction,
): Promise<void> {
  const cdpSessionId = await cdp.attachToTarget(targetId)

  switch (action.kind) {
    case 'hover': {
      await cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: Math.round(action.x), y: Math.round(action.y) },
        cdpSessionId,
      )
      return
    }
    case 'click': {
      const x = Math.round(action.x)
      const y = Math.round(action.y)
      const button = action.button ?? 'left'
      const clickCount = Math.max(1, Math.min(3, action.clickCount ?? 1))
      // Pipeline all 3 sends over the single CDP WebSocket (strict FIFO execution) to cut click RTT ~3x.
      await Promise.all([
        cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, cdpSessionId),
        cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount }, cdpSessionId),
        cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount }, cdpSessionId),
      ])
      return
    }
    case 'mouseDown': {
      const x = Math.round(action.x)
      const y = Math.round(action.y)
      const button = action.button ?? 'left'
      const clickCount = Math.max(1, Math.min(3, action.clickCount ?? 1))
      await cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x, y, button, clickCount },
        cdpSessionId,
      )
      return
    }
    case 'mouseUp': {
      const x = Math.round(action.x)
      const y = Math.round(action.y)
      const button = action.button ?? 'left'
      const clickCount = Math.max(1, Math.min(3, action.clickCount ?? 1))
      await cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseReleased', x, y, button, clickCount },
        cdpSessionId,
      )
      return
    }
    case 'scroll': {
      await cdp.send(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseWheel',
          x: Math.round(action.x),
          y: Math.round(action.y),
          deltaX: Math.round(action.deltaX),
          deltaY: Math.round(action.deltaY),
        },
        cdpSessionId,
      )
      return
    }
    case 'pressKey': {
      const resolved = resolveKeyboardDispatch(action)
      if (!resolved) {
        throw new Error(`Unsupported navigation key "${String(action.key)}"`)
      }
      await cdp.send(
        'Input.dispatchKeyEvent',
        {
          type: 'keyDown',
          key: resolved.key,
          code: resolved.code,
          windowsVirtualKeyCode: resolved.keyCode,
          nativeVirtualKeyCode: resolved.keyCode,
          ...(resolved.modifiers ? { modifiers: resolved.modifiers } : {}),
          ...(resolved.text ? { text: resolved.text, unmodifiedText: resolved.text } : {}),
          ...(resolved.commands && resolved.commands.length > 0 ? { commands: resolved.commands } : {}),
        },
        cdpSessionId,
      )
      await cdp.send(
        'Input.dispatchKeyEvent',
        {
          type: 'keyUp',
          key: resolved.key,
          code: resolved.code,
          windowsVirtualKeyCode: resolved.keyCode,
          nativeVirtualKeyCode: resolved.keyCode,
          ...(resolved.modifiers ? { modifiers: resolved.modifiers } : {}),
        },
        cdpSessionId,
      )
      return
    }
    case 'insertText': {
      const text = action.text.slice(0, 4096)
      await cdp.send('Input.insertText', { text }, cdpSessionId)
      return
    }
  }
}
