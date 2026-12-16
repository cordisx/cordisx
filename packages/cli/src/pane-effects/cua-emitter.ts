import { emitPaneVisualEffect } from './effects-hub.js'
import {
  formatKeyComboLabel,
  formatMaskedTypeLabel,
  type PaneVisualEffectAction,
  type PaneVisualEffectActor,
  type PaneVisualEffectBox,
  type PaneVisualEffectEvent,
  type PaneVisualEffectInput,
  sanitizeFiniteCoordinate,
  sanitizePaneEffectBox,
  sanitizePositiveDimension,
} from './types.js'

interface CachedWindowGeometry {
  readonly viewportWidth?: number | undefined
  readonly viewportHeight?: number | undefined
  readonly windowX?: number | undefined
  readonly windowY?: number | undefined
  readonly elementBoxes: ReadonlyMap<number, PaneVisualEffectBox>
  readonly updatedAtMs: number
}

const MAX_CACHED_WINDOWS = 24
const windowGeometryCache = new Map<string, CachedWindowGeometry>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readBoxLike(value: unknown): PaneVisualEffectBox | undefined {
  if (!isRecord(value)) return undefined
  const direct = sanitizePaneEffectBox(value)
  if (direct) return direct
  const width = sanitizePositiveDimension(value.w ?? value.width)
  const height = sanitizePositiveDimension(value.h ?? value.height)
  const x = sanitizeFiniteCoordinate(value.x ?? value.left)
  const y = sanitizeFiniteCoordinate(value.y ?? value.top)
  if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined
  return { x, y, width, height }
}

function parseSnapshotElements(
  payload: Record<string, unknown>,
  windowX: number,
  windowY: number,
): Map<number, PaneVisualEffectBox> {
  const boxes = new Map<number, PaneVisualEffectBox>()
  const rawList = Array.isArray(payload.elements)
    ? payload.elements
    : Array.isArray(payload.nodes)
    ? payload.nodes
    : Array.isArray(payload.tree)
    ? payload.tree
    : []

  const visit = (item: unknown, depth: number): void => {
    if (depth > 8 || !isRecord(item)) return
    const idx = item.element_index ?? item.elementIndex ?? item.index
    if (typeof idx === 'number' && Number.isSafeInteger(idx) && idx >= 0) {
      const rawBox = readBoxLike(item.normalizedBounds ?? item.bounds ?? item.frame ?? item.rect)
      if (rawBox) {
        const normalized: PaneVisualEffectBox = item.normalizedBounds
          ? rawBox
          : {
            x: Math.max(0, Math.round((rawBox.x - windowX) * 100) / 100),
            y: Math.max(0, Math.round((rawBox.y - windowY) * 100) / 100),
            width: rawBox.width,
            height: rawBox.height,
          }
        boxes.set(idx, normalized)
      }
    }
    if (Array.isArray(item.children)) {
      for (const child of item.children) {
        visit(child, depth + 1)
      }
    }
  }

  for (const item of rawList) {
    visit(item, 0)
  }
  return boxes
}

/**
 * Cache window viewport dimensions and AX element boxes observed in a `desktop-cua` snapshot
 * so subsequent `element_index`-addressed clicks/scrolls/typing resolve to exact pane coordinates.
 */
export function recordCuaSnapshotGeometry(
  nodeId: string | undefined,
  params: Readonly<Record<string, unknown>>,
  resultData: unknown,
): void {
  if (!isRecord(resultData)) return
  const pid = typeof params.pid === 'number' ? params.pid : undefined
  const windowId = typeof params.window_id === 'number' ? params.window_id : undefined
  if (pid === undefined || windowId === undefined) return

  const winObj = isRecord(resultData.window) ? resultData.window : undefined
  const windowBox = readBoxLike(
    resultData.window_bounds ?? resultData.windowBounds ?? winObj?.bounds ?? winObj?.frame ?? resultData.bounds,
  )
  const screenshotObj = isRecord(resultData.screenshot) ? resultData.screenshot : undefined
  const viewportWidth = sanitizePositiveDimension(
    resultData.screenshot_width
      ?? resultData.screenshotWidth
      ?? screenshotObj?.width
      ?? windowBox?.width,
  )
  const viewportHeight = sanitizePositiveDimension(
    resultData.screenshot_height
      ?? resultData.screenshotHeight
      ?? screenshotObj?.height
      ?? windowBox?.height,
  )
  const windowX = windowBox?.x ?? 0
  const windowY = windowBox?.y ?? 0
  const elementBoxes = parseSnapshotElements(resultData, windowX, windowY)
  const cacheKey = `${nodeId ?? ''}:${pid}:${windowId}`

  windowGeometryCache.delete(cacheKey)
  windowGeometryCache.set(cacheKey, {
    viewportWidth,
    viewportHeight,
    windowX,
    windowY,
    elementBoxes,
    updatedAtMs: Date.now(),
  })
  while (windowGeometryCache.size > MAX_CACHED_WINDOWS) {
    const oldestKey = windowGeometryCache.keys().next().value
    if (oldestKey === undefined) break
    windowGeometryCache.delete(oldestKey)
  }
}

export function clearCuaSnapshotGeometryCache(): void {
  windowGeometryCache.clear()
}

function mapCuaActionToEffectAction(canonicalAction: string): PaneVisualEffectAction | undefined {
  switch (canonicalAction) {
    case 'click':
      return 'click'
    case 'double-click':
    case 'double_click':
      return 'double-click'
    case 'right-click':
    case 'right_click':
      return 'right-click'
    case 'scroll':
      return 'scroll'
    case 'type':
    case 'type_text':
    case 'set-value':
    case 'set_value':
      return 'type'
    case 'key':
    case 'press_key':
    case 'hotkey':
      return 'key'
    case 'drag':
      return 'drag'
    case 'swipe':
      return 'swipe'
    case 'move':
    case 'hover':
      return 'move'
    default:
      return undefined
  }
}

function resolveScrollDeltas(
  direction: unknown,
  amount: unknown,
): { readonly deltaX?: number | undefined; readonly deltaY?: number | undefined } {
  const magnitude = typeof amount === 'number' && Number.isFinite(amount) && amount > 0
    ? Math.min(2_000, Math.round(amount * 40))
    : 120
  switch (direction) {
    case 'up':
      return { deltaX: 0, deltaY: -magnitude }
    case 'down':
      return { deltaX: 0, deltaY: magnitude }
    case 'left':
      return { deltaX: -magnitude, deltaY: 0 }
    case 'right':
      return { deltaX: magnitude, deltaY: 0 }
    default:
      return {}
  }
}

export interface EmitCuaVisualEffectInput {
  readonly nodeId?: string | undefined
  readonly canonicalAction: string
  readonly params: Readonly<Record<string, unknown>>
  readonly resultData?: unknown
  readonly actor?: PaneVisualEffectActor | undefined
  readonly emit?: ((input: PaneVisualEffectInput) => PaneVisualEffectEvent) | undefined
}

/**
 * Translate a `desktop-cua` capability invocation into a normalized, secret-redacted
 * `PaneVisualEffectEvent` and publish it to the PaneEffectsHub.
 */
export function emitCuaCapabilityVisualEffect(input: EmitCuaVisualEffectInput): PaneVisualEffectEvent | undefined {
  const { nodeId, canonicalAction, params, resultData } = input

  if (canonicalAction === 'snapshot' || canonicalAction === 'get_window_state') {
    recordCuaSnapshotGeometry(nodeId, params, resultData)
    return undefined
  }

  const effectAction = mapCuaActionToEffectAction(canonicalAction)
  if (!effectAction) return undefined

  const pid = typeof params.pid === 'number' ? params.pid : undefined
  const windowId = typeof params.window_id === 'number' ? params.window_id : undefined
  const targetKey = pid !== undefined && windowId !== undefined ? `${pid}:${windowId}` : undefined
  const cached = targetKey ? windowGeometryCache.get(`${nodeId ?? ''}:${targetKey}`) : undefined

  const elementIndex = typeof params.element_index === 'number' ? params.element_index : undefined
  const resultRecord = isRecord(resultData) ? resultData : undefined
  const resultBox = readBoxLike(
    resultRecord?.bounds ?? resultRecord?.normalizedBounds ?? resultRecord?.frame ?? resultRecord?.box,
  )
  const cachedBox = elementIndex !== undefined ? cached?.elementBoxes.get(elementIndex) : undefined
  const box = resultBox ?? cachedBox

  let x = sanitizeFiniteCoordinate(params.x ?? resultRecord?.x)
  let y = sanitizeFiniteCoordinate(params.y ?? resultRecord?.y)
  if (x === undefined && y === undefined && box) {
    x = Math.round((box.x + box.width / 2) * 100) / 100
    y = Math.round((box.y + box.height / 2) * 100) / 100
  }

  const endX = sanitizeFiniteCoordinate(params.end_x ?? params.endX)
  const endY = sanitizeFiniteCoordinate(params.end_y ?? params.endY)
  const viewportWidth = sanitizePositiveDimension(
    params.viewport_width ?? params.viewportWidth ?? resultRecord?.viewport_width ?? cached?.viewportWidth,
  )
  const viewportHeight = sanitizePositiveDimension(
    params.viewport_height ?? params.viewportHeight ?? resultRecord?.viewport_height ?? cached?.viewportHeight,
  )

  const actor: PaneVisualEffectActor = input.actor
    ?? (params._actor === 'user' ? 'user' : 'ai')

  const scrollDeltas = effectAction === 'scroll'
    ? resolveScrollDeltas(params.direction, params.amount)
    : {}

  let label: string | undefined
  let textLength: number | undefined
  if (canonicalAction === 'type' || canonicalAction === 'type_text') {
    const rawText = typeof params.text === 'string' ? params.text : ''
    textLength = rawText.length
    label = formatMaskedTypeLabel(textLength)
  } else if (canonicalAction === 'set-value' || canonicalAction === 'set_value') {
    if (typeof params.value === 'string') {
      textLength = params.value.length
      label = formatMaskedTypeLabel(textLength)
    } else {
      label = '设置值'
    }
  } else if (canonicalAction === 'key' || canonicalAction === 'press_key') {
    const modifiers = Array.isArray(params.modifiers)
      ? params.modifiers.filter((item): item is string => typeof item === 'string')
      : []
    const keyName = typeof params.key === 'string' ? [params.key] : []
    label = formatKeyComboLabel([...modifiers, ...keyName])
  } else if (canonicalAction === 'hotkey') {
    const keys = Array.isArray(params.keys)
      ? params.keys.filter((item): item is string => typeof item === 'string')
      : []
    label = formatKeyComboLabel(keys)
  }

  const publish = input.emit ?? emitPaneVisualEffect
  return publish({
    ...(nodeId ? { nodeId } : {}),
    paneType: 'desktop-cua',
    ...(targetKey ? { targetKey } : {}),
    actor,
    action: effectAction,
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    ...(endX !== undefined ? { endX } : {}),
    ...(endY !== undefined ? { endY } : {}),
    ...(viewportWidth !== undefined ? { viewportWidth } : {}),
    ...(viewportHeight !== undefined ? { viewportHeight } : {}),
    ...(scrollDeltas.deltaX !== undefined ? { deltaX: scrollDeltas.deltaX } : {}),
    ...(scrollDeltas.deltaY !== undefined ? { deltaY: scrollDeltas.deltaY } : {}),
    ...(box !== undefined ? { box } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(textLength !== undefined ? { textLength } : {}),
  })
}

/**
 * Emit a visual effect when this Host proxies a remote Mesh capability invocation
 * (`desktop-cua`, `browser-cdp`, `mobile-adb`) so local viewers watching a remote pane
 * see the AI/user operation immediately even though execution happened on the remote node.
 */
export function emitRemoteMeshCapabilityVisualEffect(input: {
  readonly nodeId: string
  readonly capabilityId: string
  readonly action: string
  readonly params: Readonly<Record<string, unknown>>
  readonly resultData?: unknown
  readonly actor?: PaneVisualEffectActor | undefined
  readonly emit?: ((input: PaneVisualEffectInput) => PaneVisualEffectEvent) | undefined
}): PaneVisualEffectEvent | undefined {
  const { nodeId, capabilityId, action, params, resultData, actor, emit } = input

  if (capabilityId === 'desktop-cua') {
    return emitCuaCapabilityVisualEffect({
      nodeId,
      canonicalAction: action,
      params,
      resultData,
      actor,
      emit,
    })
  }

  if (capabilityId === 'browser-cdp') {
    const mappedAction = action === 'inspect-point'
      ? 'highlight'
      : action === 'press-key'
      ? 'key'
      : action === 'insert-text'
      ? 'type'
      : mapCuaActionToEffectAction(action)
    if (!mappedAction) return undefined
    const publish = emit ?? emitPaneVisualEffect
    const targetKey = typeof params.sessionId === 'string' ? params.sessionId : undefined
    const x = sanitizeFiniteCoordinate(params.x)
    const y = sanitizeFiniteCoordinate(params.y)
    const deltaX = sanitizeFiniteCoordinate(params.deltaX)
    const deltaY = sanitizeFiniteCoordinate(params.deltaY)
    const textLength = action === 'insert-text' && typeof params.text === 'string' ? params.text.length : undefined
    const label = action === 'press-key' && typeof params.key === 'string'
      ? formatKeyComboLabel([params.key])
      : textLength !== undefined
      ? formatMaskedTypeLabel(textLength)
      : undefined
    return publish({
      nodeId,
      paneType: 'browser-cdp',
      ...(targetKey ? { targetKey } : {}),
      actor: actor ?? 'ai',
      action: mappedAction,
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...(deltaX !== undefined ? { deltaX } : {}),
      ...(deltaY !== undefined ? { deltaY } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(textLength !== undefined ? { textLength } : {}),
    })
  }

  if (capabilityId === 'mobile-adb' || capabilityId === 'mobile-screen') {
    const mappedAction = action === 'tap'
      ? 'click'
      : action === 'long-press' || action === 'long_press'
      ? 'click'
      : action === 'input-text' || action === 'input_text' || action === 'type'
      ? 'type'
      : action === 'keyevent' || action === 'key' || action === 'press-key'
      ? 'key'
      : mapCuaActionToEffectAction(action)
    if (!mappedAction) return undefined
    const publish = emit ?? emitPaneVisualEffect
    const targetKey = typeof params.serial === 'string'
      ? params.serial
      : typeof params.deviceId === 'string'
      ? params.deviceId
      : undefined
    const x = sanitizeFiniteCoordinate(params.x ?? params.x1 ?? params.startX)
    const y = sanitizeFiniteCoordinate(params.y ?? params.y1 ?? params.startY)
    const endX = sanitizeFiniteCoordinate(params.endX ?? params.end_x ?? params.x2)
    const endY = sanitizeFiniteCoordinate(params.endY ?? params.end_y ?? params.y2)
    const viewportWidth = sanitizePositiveDimension(params.viewportWidth ?? params.viewport_width)
    const viewportHeight = sanitizePositiveDimension(params.viewportHeight ?? params.viewport_height)
    const textLength = mappedAction === 'type' && typeof params.text === 'string' ? params.text.length : undefined
    const rawKey = typeof params.key === 'string'
      ? params.key
      : typeof params.keyevent === 'string'
      ? params.keyevent
      : undefined
    const label = mappedAction === 'key' && rawKey
      ? formatKeyComboLabel([rawKey])
      : textLength !== undefined
      ? formatMaskedTypeLabel(textLength)
      : undefined
    return publish({
      nodeId,
      paneType: 'mobile-adb',
      ...(targetKey ? { targetKey } : {}),
      actor: actor ?? 'ai',
      action: mappedAction,
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...(endX !== undefined ? { endX } : {}),
      ...(endY !== undefined ? { endY } : {}),
      ...(viewportWidth !== undefined ? { viewportWidth } : {}),
      ...(viewportHeight !== undefined ? { viewportHeight } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(textLength !== undefined ? { textLength } : {}),
    })
  }

  return undefined
}
