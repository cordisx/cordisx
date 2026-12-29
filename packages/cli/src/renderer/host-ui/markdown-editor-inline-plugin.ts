import { definePlugin, type Shikitor } from '@shikitor/core'
import { isImeComposingKeyboardEvent } from '../../ime-composition.js'
import {
  type AtomicReplacementRange,
  clipVisualRange,
  type CollapsedReplacementRange,
  type InlineReplacementMetric,
  normalizeAtomicReplacementSelection,
  normalizeCollapsedReplacementSelection,
  resolveAtomicDeletionRange,
  resolveAtomicReplacementBoundary,
  resolveCollapsedReplacementBoundary,
  resolveInlineReplacementCursorX,
  resolveReplacementScrollLeft,
  resolveVisibleArrowOffset,
  resolveVisualCharacterAtX,
} from '@shikitor/core/plugins/inline-replacements'
import type { MarkdownEditorInlineReplacementRect } from '../../ui.js'
import {
  ATTACHED_CARET_AFFINITY_SYMBOL,
  ATTACHED_CARET_GEOMETRY_SYMBOL,
  type AttachedCaretAffinityBridge,
  resolveLiveLineBounds,
  syncAttachedScrollTop,
} from './markdown-editor-caret-geometry.js'
import {
  collectAtomicRanges,
  collectCollapsedRanges,
  collectDomSelectionRects,
  currentReplacementElements,
  hitTestInlineReplacement,
  installCspSafeOutputInnerHtml,
  resolveDomCaretPosition,
  resolveDomPointerOffset,
  syncInlineReplacementStyles,
} from './markdown-editor-inline-dom.js'
import {
  type CaretAffinity,
  executeInlineReplacementShortcut,
  isApplePlatform,
  isModifierOnlyKey,
} from './markdown-editor-keyboard-nav.js'

export interface MarkdownEditorInlinePluginCallbacks {
  readonly onHover?: ((id: string | undefined, rect?: MarkdownEditorInlineReplacementRect) => void) | undefined
  readonly onClick?: ((id: string, rect: MarkdownEditorInlineReplacementRect) => void) | undefined
  readonly onRemove?: ((id: string) => void) | undefined
  readonly onValueChange?: ((value: string) => void) | undefined
  readonly onLayoutChange?: (() => void) | undefined
}

interface ShikitorCursorInternal extends Shikitor {
  [ATTACHED_CARET_GEOMETRY_SYMBOL]?: boolean
  [ATTACHED_CARET_AFFINITY_SYMBOL]?: AttachedCaretAffinityBridge
  _getCursorAbsolutePosition: (
    cursor: { readonly line: number; readonly character: number; readonly offset: number },
    lineOffset?: number,
  ) => { readonly x: number; readonly y: number }
}

interface PendingNativeNavigation {
  readonly anchor: number
  readonly focus: number
  readonly direction: 'left' | 'right'
  readonly key: string
  readonly shiftKey: boolean
  readonly ranges: readonly CollapsedReplacementRange[]
  readonly atomicRanges: readonly AtomicReplacementRange[]
}

const CLICK_DRAG_THRESHOLD_PX = 4

function isWordCharacter(character: string | undefined): boolean {
  return character !== undefined && /[\w$]/.test(character)
}

function resolveSelectionFocusOffset(input: HTMLTextAreaElement): number {
  return input.selectionDirection === 'backward' ? input.selectionStart : input.selectionEnd
}

function getSelectionEdges(input: HTMLTextAreaElement): { readonly anchor: number; readonly focus: number } {
  const backward = input.selectionDirection === 'backward'
  return {
    anchor: backward ? input.selectionEnd : input.selectionStart,
    focus: backward ? input.selectionStart : input.selectionEnd,
  }
}

function deleteAtomicRange(
  input: HTMLTextAreaElement,
  start: number,
  end: number,
  key: 'Backspace' | 'Delete',
): void {
  const doc = input.ownerDocument
  const view = doc.defaultView
  const previousValue = input.value
  input.setSelectionRange(start, end, 'forward')
  let deleted = false
  if (typeof doc.execCommand === 'function') {
    try {
      deleted = doc.execCommand('delete') && input.value !== previousValue
    } catch {
      deleted = false
    }
  }
  if (!deleted) {
    input.setRangeText('', start, end, 'start')
    if (view !== null && typeof view.InputEvent === 'function') {
      input.dispatchEvent(
        new view.InputEvent('input', {
          bubbles: true,
          inputType: key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward',
        }),
      )
    } else {
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
  }
  if (view !== null) doc.dispatchEvent(new view.Event('selectionchange'))
}

/**
 * Attached-mode-safe Shikitor plugin for `inlineReplacements`.
 * Built directly on `@shikitor/core` + `@shikitor/core/plugins/inline-replacements`
 * primitives so atomic caret/selection/deletion, soft-wrapped cursor geometry,
 * and hover/click/remove callbacks work cleanly with CordisX's attached textarea.
 */
export function createMarkdownEditorInlinePlugin(
  getCallbacks: () => MarkdownEditorInlinePluginCallbacks,
) {
  return definePlugin({
    name: 'cordisx-inline-replacements',
    inject: ['shikitor'],
    apply(ctx: unknown) {
      const pluginCtx = ctx as {
        readonly shikitor: ShikitorCursorInternal
        on(event: string, listener: () => void): () => void
      }
      const shikitor = pluginCtx.shikitor
      const target = shikitor.element
      const output = target.querySelector<HTMLElement>('.shikitor-output')
      const container = target.querySelector<HTMLElement>('.shikitor-container')
      const input = shikitor.inputElement ?? target.querySelector<HTMLTextAreaElement>('.shikitor-input')
      if (output === null || container === null || input === null) return

      const doc = target.ownerDocument
      const view = doc.defaultView
      const pointerTarget: HTMLElement = target.classList.contains('shikitor--attached') ? input : target

      const selectionLayer = doc.createElement('div')
      selectionLayer.className = 'shikitor-inline-replacement-selection'
      container.append(selectionLayer)

      let renderFrame: number | undefined
      let normalizationFrame: number | undefined
      let pendingNativeNavigation: PendingNativeNavigation | undefined
      let localAffinity: CaretAffinity = 'downstream'
      let preferredVerticalX: number | undefined
      let pointerAnchor: number | undefined
      let mappedPointerSelection: { readonly anchor: number; readonly focus: number } | undefined
      let mappedPointerExpiresAt = 0
      let pendingRemove: { readonly id: string; readonly pointerId: number } | undefined
      let pendingClick:
        | {
          readonly id: string
          readonly rect: MarkdownEditorInlineReplacementRect
          readonly x: number
          readonly y: number
          readonly pointerId: number
        }
        | undefined
      let hoveredId: string | undefined
      let hoveredElement: HTMLElement | undefined
      let hoveredRemoveZone = false

      const lineHeightPx = () => Number.parseFloat(view?.getComputedStyle(input).lineHeight ?? '') || 22
      const replacementElements = () => currentReplacementElements(output, shikitor.value)
      const hasActiveReplacement = () => replacementElements().length > 0
      const atomicRanges = () => collectAtomicRanges(replacementElements())
      const collapsedRanges = () => collectCollapsedRanges(replacementElements())
      const detectApple = () => {
        let platform: string | undefined
        try {
          platform = (shikitor as { readonly input?: { readonly platform?: string } }).input?.platform
        } catch {
          platform = undefined
        }
        return isApplePlatform(platform, view?.navigator)
      }
      const getCaretAffinity = (): CaretAffinity => shikitor[ATTACHED_CARET_AFFINITY_SYMBOL]?.get() ?? localAffinity
      const setCaretAffinity = (affinity: CaretAffinity, offset?: number) => {
        localAffinity = affinity
        shikitor[ATTACHED_CARET_AFFINITY_SYMBOL]?.set(affinity, offset)
      }

      const visualScrollLeft = () => {
        const value = target.style.getPropertyValue('--shikitor-visual-scroll-l')
          || target.style.getPropertyValue('--shikitor-scroll-l')
        const parsed = Number.parseFloat(value)
        return Number.isFinite(parsed) ? parsed : input.scrollLeft
      }

      const previousCursorPosition = shikitor._getCursorAbsolutePosition.bind(shikitor)
      const fallbackMetrics = (
        line: number,
        getSourcePos: typeof previousCursorPosition,
      ): InlineReplacementMetric[] =>
        replacementElements()
          .flatMap(element => {
            const start = Number(element.dataset.shikitorSourceStart)
            const end = Number(element.dataset.shikitorSourceEnd)
            if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return []
            const startPos = shikitor.rawTextHelper.resolvePosition(start)
            const endPos = shikitor.rawTextHelper.resolvePosition(end)
            if (startPos.line !== line || endPos.line !== line) return []
            return [{
              atomic: element.dataset.shikitorInlineReplacementInteraction === 'atomic',
              start,
              end,
              sourceStartX: getSourcePos(startPos).x,
              sourceEndX: getSourcePos(endPos).x,
              visualWidth: element.getBoundingClientRect().width,
            }]
          })
          .sort((a, b) => a.start - b.start)

      let geometryActive = true
      const ownCursorGeometry = shikitor[ATTACHED_CARET_GEOMETRY_SYMBOL] !== true
      const resolveCursorPosition: typeof previousCursorPosition = (cursor, lineOffset = 0) => {
        if (!geometryActive || !hasActiveReplacement()) return previousCursorPosition(cursor, lineOffset)
        const domPos = resolveDomCaretPosition(
          output,
          container,
          input.value,
          cursor.offset,
          lineHeightPx(),
          getCaretAffinity(),
        )
        if (domPos !== undefined) {
          return { x: domPos.x, y: lineOffset < 0 ? domPos.yTop : domPos.yBottom }
        }
        const sourcePos = previousCursorPosition(cursor, lineOffset)
        return {
          ...sourcePos,
          x: resolveInlineReplacementCursorX(
            sourcePos.x,
            cursor.offset,
            fallbackMetrics(cursor.line, previousCursorPosition),
          ),
        }
      }
      if (ownCursorGeometry) shikitor._getCursorAbsolutePosition = resolveCursorPosition

      const clearHover = (notify: boolean) => {
        if (hoveredElement !== undefined) {
          delete hoveredElement.dataset.cxInlineHover
          delete hoveredElement.dataset.cxInlineRemoveHover
          hoveredElement = undefined
        }
        hoveredRemoveZone = false
        delete input.dataset.cxInlineCursor
        if (hoveredId !== undefined) {
          hoveredId = undefined
          if (notify) getCallbacks().onHover?.(undefined)
        }
      }

      const syncVisualScroll = () => {
        if (!hasActiveReplacement()) {
          target.style.removeProperty('--shikitor-visual-scroll-l')
          target.style.setProperty('--shikitor-scroll-l', `${input.scrollLeft}px`)
          target.style.setProperty('--shikitor-offset-x', `${-input.scrollLeft}px`)
          output.scrollLeft = input.scrollLeft
          return
        }
        const viewportWidth = container.clientWidth
        const maximum = Math.max(0, output.scrollWidth - viewportWidth)
        let scrollLeft = resolveReplacementScrollLeft(
          input.scrollLeft,
          input.scrollWidth,
          output.scrollWidth,
          viewportWidth,
        )
        if (doc.activeElement === input && maximum > 0) {
          const focus = shikitor.rawTextHelper.resolvePosition(resolveSelectionFocusOffset(input))
          const focusX = shikitor._getCursorAbsolutePosition(focus).x
          if (focusX < scrollLeft) scrollLeft = focusX
          else if (focusX > scrollLeft + viewportWidth) scrollLeft = focusX - viewportWidth
          scrollLeft = Math.min(maximum, Math.max(0, scrollLeft))
        }
        target.style.setProperty('--shikitor-visual-scroll-l', `${scrollLeft}px`)
        target.style.setProperty('--shikitor-scroll-l', `${scrollLeft}px`)
        target.style.setProperty('--shikitor-offset-x', `${-scrollLeft}px`)
        output.scrollLeft = scrollLeft
      }

      const renderCursor = () => {
        syncAttachedScrollTop(input, target, output, hasActiveReplacement())
        const focusOffset = doc.activeElement === input
          ? resolveSelectionFocusOffset(input)
          : shikitor.cursor.offset
        const bounds = resolveLiveLineBounds(input.value, focusOffset)
        const position = shikitor._getCursorAbsolutePosition(
          { line: bounds.line, character: bounds.character, offset: focusOffset },
          -1,
        )
        target.style.setProperty('--shikitor-cursor-t', `${position.y}px`)
        target.style.setProperty('--shikitor-cursor-l', `${position.x}px`)
      }

      const renderSelection = () => {
        selectionLayer.replaceChildren()
        const start = Math.min(input.selectionStart, input.selectionEnd)
        const end = Math.max(input.selectionStart, input.selectionEnd)
        if (start === end || doc.activeElement !== input || !hasActiveReplacement()) return

        const domRects = collectDomSelectionRects(output, container, shikitor, start, end, lineHeightPx())
        if (domRects !== undefined) {
          for (const rect of domRects) {
            const marker = doc.createElement('div')
            marker.className = 'shikitor-inline-replacement-selection__line'
            marker.style.left = `${rect.left}px`
            marker.style.top = `${rect.top}px`
            marker.style.width = `${rect.width}px`
            marker.style.height = `${rect.height}px`
            selectionLayer.append(marker)
          }
          return
        }

        const startPos = shikitor.rawTextHelper.resolvePosition(start)
        const endPos = shikitor.rawTextHelper.resolvePosition(end)
        const lh = lineHeightPx()
        const viewportWidth = selectionLayer.clientWidth || container.clientWidth
        for (let line = startPos.line; line <= endPos.line; line++) {
          const lineStart = shikitor.rawTextHelper.lineStart({ line, character: 0 })
          const lineEnd = shikitor.rawTextHelper.lineEnd({ line, character: 0 })
          const segStart = line === startPos.line ? start : lineStart
          const segEnd = line === endPos.line ? end : lineEnd
          const startGeom = shikitor._getCursorAbsolutePosition(shikitor.rawTextHelper.resolvePosition(segStart))
          const endGeom = shikitor._getCursorAbsolutePosition(shikitor.rawTextHelper.resolvePosition(segEnd))
          const topGeom = shikitor._getCursorAbsolutePosition(shikitor.rawTextHelper.resolvePosition(lineStart), -1)
          const clipped = clipVisualRange(
            startGeom.x - visualScrollLeft(),
            endGeom.x - visualScrollLeft(),
            viewportWidth,
          )
          if (clipped === undefined) continue
          const marker = doc.createElement('div')
          marker.className = 'shikitor-inline-replacement-selection__line'
          marker.style.left = `${clipped.left}px`
          marker.style.top = `${topGeom.y - input.scrollTop}px`
          marker.style.width = `${clipped.width}px`
          marker.style.height = `${lh}px`
          selectionLayer.append(marker)
        }
      }

      const commitSelectionModel = (anchor: number, focus: number) => {
        shikitor.selectionsRef.current[0] = {
          start: shikitor.rawTextHelper.resolvePosition(Math.min(anchor, focus)),
          end: shikitor.rawTextHelper.resolvePosition(Math.max(anchor, focus)),
        }
        shikitor.optionsRef.current.cursor = focus
      }

      const applySelection = (anchor: number, focus: number, affinity: CaretAffinity = 'downstream') => {
        if (normalizationFrame !== undefined) view?.cancelAnimationFrame(normalizationFrame)
        normalizationFrame = undefined
        pendingNativeNavigation = undefined
        setCaretAffinity(affinity, focus)
        input.setSelectionRange(
          Math.min(anchor, focus),
          Math.max(anchor, focus),
          focus < anchor ? 'backward' : 'forward',
        )
        if (view !== null) doc.dispatchEvent(new view.Event('selectionchange'))
        commitSelectionModel(anchor, focus)
        renderCursor()
        renderSelection()
      }

      const normalizeSelection = () => {
        const { anchor, focus } = getSelectionEdges(input)
        const normalized = normalizeAtomicReplacementSelection(anchor, focus, atomicRanges())
        if (normalized.anchor === anchor && normalized.focus === focus) return false
        applySelection(normalized.anchor, normalized.focus)
        return true
      }

      const resolvePointerHit = (event: MouseEvent) => {
        const hit = hitTestInlineReplacement(output, shikitor.value, event.clientX, event.clientY)
        if (hit !== undefined && hit.atomic) {
          const offset = event.clientX < hit.rect.left + hit.rect.width / 2 ? hit.start : hit.end
          return {
            hit,
            atomicRange: { start: hit.start, end: hit.end, interaction: 'atomic' as const },
            offset,
          }
        }
        const domOffset = resolveDomPointerOffset(output, shikitor, event.clientX, event.clientY)
        if (domOffset !== undefined) {
          const normalized = normalizeAtomicReplacementSelection(domOffset, domOffset, atomicRanges())
          return { hit, atomicRange: undefined, offset: normalized.focus }
        }
        const rect = container.getBoundingClientRect()
        const lh = lineHeightPx()
        const lineCount = shikitor.value.split('\n').length
        const line = Math.min(lineCount, Math.max(1, Math.floor((event.clientY - rect.top + input.scrollTop) / lh) + 1))
        const lineText = shikitor.rawTextHelper.line({ line, character: 0 })
        const lineStart = shikitor.rawTextHelper.lineStart({ line, character: 0 })
        const x = Math.max(0, event.clientX - rect.left + visualScrollLeft())
        const offset = lineStart + resolveVisualCharacterAtX(
          lineText.length,
          x,
          index => shikitor._getCursorAbsolutePosition(shikitor.rawTextHelper.resolvePosition(lineStart + index)).x,
        )
        const normalized = normalizeAtomicReplacementSelection(offset, offset, atomicRanges())
        return { hit, atomicRange: undefined, offset: normalized.focus }
      }

      const normalizePendingNativeNavigation = () => {
        if (pendingNativeNavigation === undefined) return
        if (normalizationFrame !== undefined) view?.cancelAnimationFrame(normalizationFrame)
        normalizationFrame = undefined
        const pending = pendingNativeNavigation
        pendingNativeNavigation = undefined
        const current = getSelectionEdges(input)
        if (current.anchor === pending.anchor && current.focus === pending.focus) return
        const collapsed = normalizeCollapsedReplacementSelection(
          pending.shiftKey ? pending.anchor : current.focus,
          current.focus,
          pending.direction,
          pending.ranges,
          true,
        )
        const normalizedFocus = resolveAtomicReplacementBoundary(
          collapsed.focus,
          pending.direction,
          pending.atomicRanges,
        )
        const normalized = pending.shiftKey
          ? { anchor: pending.anchor, focus: normalizedFocus }
          : { anchor: normalizedFocus, focus: normalizedFocus }
        if (normalized.anchor === current.anchor && normalized.focus === current.focus) return
        applySelection(normalized.anchor, normalized.focus)
      }

      const scheduleNativeNormalization = (pending: PendingNativeNavigation) => {
        normalizePendingNativeNavigation()
        pendingNativeNavigation = pending
        normalizationFrame = view?.requestAnimationFrame(normalizePendingNativeNavigation)
      }

      const onPointerMove = (event: PointerEvent) => {
        if (pointerAnchor !== undefined && input.hasPointerCapture?.(event.pointerId)) {
          event.preventDefault()
          if (
            pendingClick !== undefined
            && Math.hypot(event.clientX - pendingClick.x, event.clientY - pendingClick.y) > CLICK_DRAG_THRESHOLD_PX
          ) {
            pendingClick = undefined
          }
          const resolved = resolvePointerHit(event)
          mappedPointerSelection = { anchor: pointerAnchor, focus: resolved.offset }
          mappedPointerExpiresAt = performance.now() + 500
          applySelection(pointerAnchor, resolved.offset)
          return
        }
        if (!hasActiveReplacement()) {
          clearHover(true)
          return
        }
        const hit = hitTestInlineReplacement(output, shikitor.value, event.clientX, event.clientY)
        if (hit === undefined || hit.id.length === 0) {
          clearHover(true)
          return
        }
        if (hoveredElement !== hit.element) {
          if (hoveredElement !== undefined) {
            delete hoveredElement.dataset.cxInlineHover
            delete hoveredElement.dataset.cxInlineRemoveHover
          }
          hoveredElement = hit.element
          hoveredElement.dataset.cxInlineHover = 'true'
        }
        if (hoveredRemoveZone !== hit.isRemoveZone) {
          hoveredRemoveZone = hit.isRemoveZone
          if (hit.isRemoveZone) hit.element.dataset.cxInlineRemoveHover = 'true'
          else delete hit.element.dataset.cxInlineRemoveHover
        }
        input.dataset.cxInlineCursor = 'pointer'
        if (hoveredId !== hit.id) {
          hoveredId = hit.id
          getCallbacks().onHover?.(hit.id, hit.rect)
        }
      }

      const onPointerLeave = () => {
        clearHover(true)
      }

      const onPointerDown = (event: PointerEvent) => {
        preferredVerticalX = undefined
        if (event.button !== 0 || event.metaKey || event.ctrlKey || !hasActiveReplacement()) return
        const resolved = resolvePointerHit(event)
        if (resolved.hit?.isRemoveZone && resolved.hit.id.length > 0 && !input.disabled && !input.readOnly) {
          event.preventDefault()
          event.stopImmediatePropagation()
          input.focus({ preventScroll: true })
          pendingRemove = { id: resolved.hit.id, pointerId: event.pointerId }
          pendingClick = undefined
          pointerAnchor = undefined
          return
        }
        const rect = container.getBoundingClientRect()
        if (
          rect.width > 0 && rect.height > 0
          && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top
            || event.clientY > rect.bottom)
        ) {
          return
        }
        event.preventDefault()
        event.stopImmediatePropagation()
        input.focus({ preventScroll: true })
        const previousAnchor = getSelectionEdges(input).anchor
        pointerAnchor = event.shiftKey ? previousAnchor : resolved.offset
        pendingRemove = undefined
        if (!event.shiftKey && event.detail <= 1 && resolved.hit !== undefined && resolved.hit.id.length > 0) {
          pendingClick = {
            id: resolved.hit.id,
            rect: resolved.hit.rect,
            x: event.clientX,
            y: event.clientY,
            pointerId: event.pointerId,
          }
        } else {
          pendingClick = undefined
        }
        if (event.detail === 2 && resolved.atomicRange !== undefined) {
          pointerAnchor = resolved.atomicRange.start
          mappedPointerSelection = { anchor: resolved.atomicRange.start, focus: resolved.atomicRange.end }
        } else if (event.detail === 2) {
          let start = resolved.offset
          let end = resolved.offset
          while (start > 0 && isWordCharacter(shikitor.value[start - 1])) start--
          while (end < shikitor.value.length && isWordCharacter(shikitor.value[end])) end++
          pointerAnchor = start
          mappedPointerSelection = { anchor: start, focus: end }
        } else if (event.detail >= 3) {
          const position = shikitor.rawTextHelper.resolvePosition(resolved.offset)
          const start = shikitor.rawTextHelper.lineStart(position)
          const end = shikitor.rawTextHelper.lineEnd(position)
          pointerAnchor = start
          mappedPointerSelection = { anchor: start, focus: end }
        } else {
          mappedPointerSelection = { anchor: pointerAnchor, focus: resolved.offset }
        }
        applySelection(mappedPointerSelection.anchor, mappedPointerSelection.focus)
        mappedPointerExpiresAt = performance.now() + 500
        try {
          input.setPointerCapture?.(event.pointerId)
        } catch {
          // Synthetic events without an active pointer ID do not support capture.
        }
      }

      const onPointerUp = (event: PointerEvent) => {
        if (pendingRemove !== undefined && pendingRemove.pointerId === event.pointerId) {
          const removeId = pendingRemove.id
          pendingRemove = undefined
          const hit = hitTestInlineReplacement(output, shikitor.value, event.clientX, event.clientY)
          if (hit !== undefined && hit.id === removeId && hit.isRemoveZone) {
            clearHover(true)
            getCallbacks().onRemove?.(removeId)
          }
          return
        }
        if (pointerAnchor === undefined) return
        if (input.hasPointerCapture?.(event.pointerId)) input.releasePointerCapture(event.pointerId)
        mappedPointerExpiresAt = performance.now() + 500
        pointerAnchor = undefined
        if (pendingClick !== undefined && pendingClick.pointerId === event.pointerId) {
          const click = pendingClick
          pendingClick = undefined
          if (Math.hypot(event.clientX - click.x, event.clientY - click.y) <= CLICK_DRAG_THRESHOLD_PX) {
            getCallbacks().onClick?.(click.id, click.rect)
          }
        }
      }

      const onPointerCancel = (event: PointerEvent) => {
        pendingRemove = undefined
        pendingClick = undefined
        if (pointerAnchor === undefined) return
        if (input.hasPointerCapture?.(event.pointerId)) input.releasePointerCapture(event.pointerId)
        pointerAnchor = undefined
      }

      const onClickMapped = (event: MouseEvent) => {
        if (mappedPointerSelection === undefined || performance.now() > mappedPointerExpiresAt) return
        event.preventDefault()
        event.stopImmediatePropagation()
        const selection = mappedPointerSelection
        mappedPointerSelection = undefined
        view?.setTimeout(() => applySelection(selection.anchor, selection.focus), 0)
      }

      const onDoubleClick = (event: MouseEvent) => {
        if (!hasActiveReplacement()) return
        const resolved = resolvePointerHit(event)
        if (resolved.atomicRange === undefined) return
        event.preventDefault()
        event.stopImmediatePropagation()
        const selection = { anchor: resolved.atomicRange.start, focus: resolved.atomicRange.end }
        mappedPointerSelection = selection
        mappedPointerExpiresAt = performance.now() + 500
        applySelection(selection.anchor, selection.focus)
        view?.setTimeout(() => applySelection(selection.anchor, selection.focus), 0)
      }

      const onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || isImeComposingKeyboardEvent(event)) return
        if (!isModifierOnlyKey(event.key) && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
          preferredVerticalX = undefined
        }
        const currentAtomicRanges = atomicRanges()
        const currentCollapsed = collapsedRanges()
        if (currentAtomicRanges.length === 0 && currentCollapsed.length === 0) return

        const editable = !input.disabled && !input.readOnly
        const { anchor, focus } = getSelectionEdges(input)
        const handled = executeInlineReplacementShortcut({
          event,
          input,
          output,
          container,
          apple: detectApple(),
          editable,
          atomicRanges: currentAtomicRanges,
          lineHeight: lineHeightPx(),
          anchor,
          focus,
          affinity: getCaretAffinity(),
          preferredVerticalX,
          resolveLineBounds: resolveLiveLineBounds,
          applySelection,
          deleteRange: (start, end, key) => {
            setCaretAffinity('downstream')
            deleteAtomicRange(input, start, end, key)
            getCallbacks().onValueChange?.(input.value)
          },
          setPreferredVerticalX: x => {
            preferredVerticalX = x
          },
        })
        if (handled) return

        if (
          (event.key === 'Backspace' || event.key === 'Delete')
          && !event.metaKey
          && !event.altKey
          && !event.ctrlKey
          && editable
          && input.selectionStart === input.selectionEnd
        ) {
          const range = resolveAtomicDeletionRange(input.selectionStart, event.key, currentAtomicRanges)
          if (range === undefined) return
          event.preventDefault()
          event.stopImmediatePropagation()
          setCaretAffinity('downstream')
          deleteAtomicRange(input, range.start, range.end, event.key)
          getCallbacks().onValueChange?.(input.value)
          return
        }

        if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Home' || event.key === 'End') {
          view?.requestAnimationFrame(() => {
            if (!normalizeSelection()) render()
          })
          return
        }

        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        const direction = event.key === 'ArrowLeft' ? 'left' : 'right'
        const navigationRanges = [...currentCollapsed, ...currentAtomicRanges].sort((a, b) => a.start - b.start)
        if (navigationRanges.length === 0) return
        if (event.altKey || event.ctrlKey || event.metaKey) {
          scheduleNativeNormalization({
            anchor,
            focus,
            direction,
            key: event.key,
            shiftKey: event.shiftKey,
            ranges: currentCollapsed,
            atomicRanges: currentAtomicRanges,
          })
          return
        }
        const start = input.selectionStart
        const end = input.selectionEnd
        if (!event.shiftKey && start !== end) return
        const maximumOffset = input.value.length
        const nativeOffset = direction === 'left' ? Math.max(0, focus - 1) : Math.min(maximumOffset, focus + 1)
        const targetOffset = resolveVisibleArrowOffset(focus, direction, navigationRanges, maximumOffset)
        if (targetOffset === nativeOffset) return
        event.preventDefault()
        event.stopImmediatePropagation()
        const selectionAnchor = event.shiftKey && start === end
          ? resolveCollapsedReplacementBoundary(anchor, direction, currentCollapsed)
          : anchor
        applySelection(event.shiftKey ? selectionAnchor : targetOffset, targetOffset, 'downstream')
      }

      const onKeyUp = (event: KeyboardEvent) => {
        if (pendingNativeNavigation?.key === event.key) normalizePendingNativeNavigation()
        render()
      }

      const onSelect = () => {
        if (pendingNativeNavigation !== undefined) {
          normalizePendingNativeNavigation()
          render()
          return
        }
        if (!normalizeSelection()) render()
      }

      const onBlur = () => {
        preferredVerticalX = undefined
        render()
      }

      const render = () => {
        syncInlineReplacementStyles(output)
        const active = hasActiveReplacement()
        target.classList.toggle('shikitor--inline-replacement-active', active)
        if (hoveredId !== undefined && (!active || !output.contains(hoveredElement ?? null))) {
          clearHover(true)
        }
        if (pendingNativeNavigation !== undefined) normalizePendingNativeNavigation()
        else normalizeSelection()
        syncVisualScroll()
        renderCursor()
        renderSelection()
        getCallbacks().onLayoutChange?.()
      }

      const scheduleRender = () => {
        if (renderFrame !== undefined || view === null) return
        renderFrame = view.requestAnimationFrame(() => {
          renderFrame = undefined
          render()
        })
      }

      const disposeSafeInnerHtml = installCspSafeOutputInnerHtml(output, scheduleRender)
      syncInlineReplacementStyles(output)

      const Observer = view?.MutationObserver
      const observer = Observer === undefined
        ? undefined
        : new Observer(() => {
          syncInlineReplacementStyles(output)
          scheduleRender()
        })
      observer?.observe(output, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-cx-inline-width', 'data-cx-inline-height'],
      })

      pointerTarget.addEventListener('pointerdown', onPointerDown, true)
      pointerTarget.addEventListener('pointermove', onPointerMove, true)
      pointerTarget.addEventListener('pointerup', onPointerUp, true)
      pointerTarget.addEventListener('pointercancel', onPointerCancel, true)
      pointerTarget.addEventListener('pointerleave', onPointerLeave)
      pointerTarget.addEventListener('click', onClickMapped, true)
      pointerTarget.addEventListener('dblclick', onDoubleClick, true)
      input.addEventListener('keydown', onKeyDown)
      input.addEventListener('select', onSelect)
      input.addEventListener('selectionchange', onSelect)
      input.addEventListener('keyup', onKeyUp)
      input.addEventListener('scroll', render)
      input.addEventListener('focus', render)
      input.addEventListener('blur', onBlur)
      const disposeChange = pluginCtx.on('shikitor/change', scheduleRender)
      const disposeCursor = pluginCtx.on('shikitor/cursor-change', render)
      scheduleRender()

      return () => {
        geometryActive = false
        if (ownCursorGeometry && shikitor._getCursorAbsolutePosition === resolveCursorPosition) {
          shikitor._getCursorAbsolutePosition = previousCursorPosition
        }
        clearHover(true)
        disposeSafeInnerHtml()
        observer?.disconnect()
        if (renderFrame !== undefined) view?.cancelAnimationFrame(renderFrame)
        if (normalizationFrame !== undefined) view?.cancelAnimationFrame(normalizationFrame)
        disposeChange()
        disposeCursor()
        pointerTarget.removeEventListener('pointerdown', onPointerDown, true)
        pointerTarget.removeEventListener('pointermove', onPointerMove, true)
        pointerTarget.removeEventListener('pointerup', onPointerUp, true)
        pointerTarget.removeEventListener('pointercancel', onPointerCancel, true)
        pointerTarget.removeEventListener('pointerleave', onPointerLeave)
        pointerTarget.removeEventListener('click', onClickMapped, true)
        pointerTarget.removeEventListener('dblclick', onDoubleClick, true)
        input.removeEventListener('keydown', onKeyDown)
        input.removeEventListener('select', onSelect)
        input.removeEventListener('selectionchange', onSelect)
        input.removeEventListener('keyup', onKeyUp)
        input.removeEventListener('scroll', render)
        input.removeEventListener('focus', render)
        input.removeEventListener('blur', onBlur)
        target.style.removeProperty('--shikitor-visual-scroll-l')
        target.style.setProperty('--shikitor-scroll-l', `${input.scrollLeft}px`)
        target.style.setProperty('--shikitor-offset-x', `${-input.scrollLeft}px`)
        output.scrollLeft = input.scrollLeft
        selectionLayer.remove()
        target.classList.remove('shikitor--inline-replacement-active')
      }
    },
  })
}
