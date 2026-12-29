import { isPostCompositionEndConfirmKeyDown } from '../../ime-composition.js'
import type { CaretInlineReplacementSpan } from './markdown-editor-caret-geometry.js'
import type { DomCaretPosition } from './markdown-editor-inline-dom.js'

const IME_OFFSET_EPSILON_PX = 0.5

export interface ImeAlignmentOffset {
  readonly dx: number
  readonly dy: number
}

export interface ImeAlignmentOffsetInput {
  readonly visualX: number
  readonly visualY: number
  readonly visualScrollLeft: number
  readonly visualScrollTop: number
  readonly nativeX: number
  readonly nativeY: number
  readonly nativeScrollLeft: number
  readonly nativeScrollTop: number
  readonly originDeltaX?: number
  readonly originDeltaY?: number
}

export interface AttachedImeAlignmentController {
  readonly sync: (replacements?: readonly CaretInlineReplacementSpan[]) => void
  readonly dispose: () => void
}

export interface AttachedImeAlignmentParams {
  readonly input: HTMLTextAreaElement
  readonly container: HTMLElement
  readonly output: HTMLElement
  readonly getInlineReplacements: (liveValue: string) => readonly CaretInlineReplacementSpan[]
  readonly lineHeightPx: () => number
  readonly resolveVisualPosition: (
    liveValue: string,
    offset: number,
    lineHeight: number,
    replacements: readonly CaretInlineReplacementSpan[],
  ) => DomCaretPosition | undefined
  readonly measureNativePosition: (
    liveValue: string,
    offset: number,
    lineHeight: number,
  ) => DomCaretPosition | undefined
  readonly onSyncCaret: () => void
}

export function isImePreAlignKeyDown(event: Pick<KeyboardEvent, 'key' | 'keyCode' | 'isComposing'>): boolean {
  if (isPostCompositionEndConfirmKeyDown(event)) return false
  return event.key === 'Process' || event.keyCode === 229 || event.isComposing
}

/**
 * Computes the CSS `translate3d(dx, dy, 0)` delta needed on the resident
 * transparent `<textarea>` so its native IME composition range (blue underline
 * and OS candidate popup anchor) coincides with the visual text in `.shikitor-output`.
 */
export function computeImeAlignmentOffset(input: ImeAlignmentOffsetInput): ImeAlignmentOffset {
  const rawDx = (input.originDeltaX ?? 0)
    + (input.visualX - input.visualScrollLeft)
    - (input.nativeX - input.nativeScrollLeft)
  const rawDy = (input.originDeltaY ?? 0)
    + (input.visualY - input.visualScrollTop)
    - (input.nativeY - input.nativeScrollTop)
  const dx = Math.abs(rawDx) < IME_OFFSET_EPSILON_PX ? 0 : Math.round(rawDx * 100) / 100
  const dy = Math.abs(rawDy) < IME_OFFSET_EPSILON_PX ? 0 : Math.round(rawDy * 100) / 100
  return { dx, dy }
}

/**
 * Resolves the character offset in `liveValue` that anchors the active IME
 * composition start, handling both pre-mutation `compositionupdate` and
 * post-mutation `input` events.
 */
export function resolveCompositionAnchorOffset(
  liveValue: string,
  selectionStart: number,
  selectionEnd: number,
  trackedStartOffset: number | undefined,
  compositionData: string,
): number {
  const clamp = (value: number) =>
    Math.max(0, Math.min(liveValue.length, Number.isFinite(value) ? Math.trunc(value) : 0))
  const selStart = clamp(Math.min(selectionStart, selectionEnd))
  const selEnd = clamp(Math.max(selectionStart, selectionEnd))
  if (trackedStartOffset !== undefined) {
    const clampedTracked = clamp(trackedStartOffset)
    if (
      compositionData.length === 0
      || liveValue.slice(clampedTracked, clampedTracked + compositionData.length) === compositionData
    ) {
      return clampedTracked
    }
  }
  if (compositionData.length > 0 && selEnd >= compositionData.length) {
    const derived = selEnd - compositionData.length
    if (liveValue.slice(derived, selEnd) === compositionData) return derived
  }
  return trackedStartOffset !== undefined ? clamp(trackedStartOffset) : selStart
}

/**
 * Translates the attached transparent `<textarea>` via CSSOM `transform` during
 * IME composition whenever active inline replacement pills shift the visual
 * text relative to the raw textarea characters, and resets cleanly afterward.
 */
export function installAttachedImeAlignment(params: AttachedImeAlignmentParams): AttachedImeAlignmentController {
  const {
    input,
    container,
    output,
    getInlineReplacements,
    lineHeightPx,
    resolveVisualPosition,
    measureNativePosition,
    onSyncCaret,
  } = params
  const doc = input.ownerDocument
  const view = doc.defaultView
  const wrapper = input.closest<HTMLElement>('.cxr-markdown-editor') ?? input.parentElement

  let active = true
  let imeComposing = false
  let imePreAligned = false
  let compositionStartOffset: number | undefined
  let lastCompositionData = ''
  let appliedDx = 0
  let appliedDy = 0

  const reset = () => {
    if (appliedDx !== 0 || appliedDy !== 0 || input.style.transform !== '') {
      appliedDx = 0
      appliedDy = 0
      input.style.transform = ''
    }
    if (wrapper !== null && wrapper.dataset.cxImeAligned !== undefined) {
      delete wrapper.dataset.cxImeAligned
    }
  }

  const clearStateAndReset = () => {
    imeComposing = false
    imePreAligned = false
    compositionStartOffset = undefined
    lastCompositionData = ''
    reset()
  }

  const sync = (replacementsInput?: readonly CaretInlineReplacementSpan[]) => {
    if (!active || (!imeComposing && !imePreAligned)) {
      reset()
      return
    }
    const liveValue = input.value
    const replacements = replacementsInput ?? getInlineReplacements(liveValue)
    if (replacements.length === 0) {
      reset()
      return
    }
    const anchorOffset = imeComposing
      ? resolveCompositionAnchorOffset(
        liveValue,
        input.selectionStart,
        input.selectionEnd,
        compositionStartOffset,
        lastCompositionData,
      )
      : Math.max(0, Math.min(liveValue.length, Math.min(input.selectionStart, input.selectionEnd)))
    const lh = lineHeightPx()
    const visualPos = resolveVisualPosition(liveValue, anchorOffset, lh, replacements)
    const nativePos = measureNativePosition(liveValue, anchorOffset, lh)
    if (visualPos === undefined || nativePos === undefined) {
      reset()
      return
    }
    const inputStyle = view?.getComputedStyle(input)
    const padL = Number.parseFloat(inputStyle?.paddingLeft ?? '') || 0
    const padT = Number.parseFloat(inputStyle?.paddingTop ?? '') || 0
    const borderL = Number.parseFloat(inputStyle?.borderLeftWidth ?? '') || 0
    const borderT = Number.parseFloat(inputStyle?.borderTopWidth ?? '') || 0
    const containerRect = container.getBoundingClientRect()
    const inputRect = input.getBoundingClientRect()
    const hasLayoutRects = containerRect.width > 0 && inputRect.width > 0
    const originDeltaX = hasLayoutRects
      ? containerRect.left - (inputRect.left - appliedDx + borderL + padL)
      : 0
    const originDeltaY = hasLayoutRects
      ? containerRect.top - (inputRect.top - appliedDy + borderT + padT)
      : 0
    const { dx, dy } = computeImeAlignmentOffset({
      visualX: visualPos.x,
      visualY: visualPos.yTop,
      visualScrollLeft: output.scrollLeft,
      visualScrollTop: output.scrollTop,
      nativeX: nativePos.x,
      nativeY: nativePos.yTop,
      nativeScrollLeft: input.scrollLeft,
      nativeScrollTop: input.scrollTop,
      originDeltaX,
      originDeltaY,
    })
    if (dx === 0 && dy === 0) {
      reset()
      return
    }
    const nextTransform = `translate3d(${dx}px, ${dy}px, 0)`
    if (appliedDx !== dx || appliedDy !== dy || input.style.transform !== nextTransform) {
      appliedDx = dx
      appliedDy = dy
      input.style.transform = nextTransform
    }
    if (wrapper !== null && wrapper.dataset.cxImeAligned !== 'true') {
      wrapper.dataset.cxImeAligned = 'true'
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (isImePreAlignKeyDown(event)) {
      if (!imeComposing) {
        imePreAligned = true
        compositionStartOffset = undefined
        lastCompositionData = ''
      }
      sync()
      return
    }
    if (!imeComposing && imePreAligned) {
      imePreAligned = false
      reset()
    }
  }

  const onKeyUp = (event: KeyboardEvent) => {
    if (!imeComposing && !event.isComposing && event.keyCode !== 229 && imePreAligned) {
      imePreAligned = false
      reset()
    }
  }

  const onCompositionStart = (event: CompositionEvent) => {
    imeComposing = true
    imePreAligned = false
    compositionStartOffset = Math.min(input.selectionStart, input.selectionEnd)
    lastCompositionData = event.data ?? ''
    onSyncCaret()
  }

  const onCompositionUpdate = (event: CompositionEvent) => {
    imeComposing = true
    imePreAligned = false
    lastCompositionData = event.data ?? ''
    if (compositionStartOffset === undefined) {
      compositionStartOffset = Math.min(input.selectionStart, input.selectionEnd)
    }
    onSyncCaret()
    queueMicrotask(() => {
      if (active) onSyncCaret()
    })
  }

  const onCompositionEnd = () => {
    clearStateAndReset()
    onSyncCaret()
    queueMicrotask(() => {
      if (active) onSyncCaret()
    })
  }

  const onBlur = () => {
    clearStateAndReset()
  }

  const onWrapperPointerDown = () => {
    clearStateAndReset()
  }

  input.addEventListener('keydown', onKeyDown)
  input.addEventListener('keyup', onKeyUp)
  input.addEventListener('blur', onBlur)
  input.addEventListener('compositionstart', onCompositionStart)
  input.addEventListener('compositionupdate', onCompositionUpdate)
  input.addEventListener('compositionend', onCompositionEnd)
  wrapper?.addEventListener('pointerdown', onWrapperPointerDown, true)

  return {
    sync,
    dispose() {
      active = false
      clearStateAndReset()
      input.removeEventListener('keydown', onKeyDown)
      input.removeEventListener('keyup', onKeyUp)
      input.removeEventListener('blur', onBlur)
      input.removeEventListener('compositionstart', onCompositionStart)
      input.removeEventListener('compositionupdate', onCompositionUpdate)
      input.removeEventListener('compositionend', onCompositionEnd)
      wrapper?.removeEventListener('pointerdown', onWrapperPointerDown, true)
    },
  }
}
