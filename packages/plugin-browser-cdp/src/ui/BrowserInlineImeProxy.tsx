import {
  type ClipboardEvent as ReactClipboardEvent,
  type CompositionEvent as ReactCompositionEvent,
  type FormEvent as ReactFormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type Ref,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { BrowserFocusedInputRect } from '../types.js'
import { computeAspectFitViewportRect } from './browser-cdp-pane-utils.js'

export interface BrowserInlineImeAnchor {
  readonly x: number
  readonly y: number
}

export interface BrowserKeyboardInputPayload {
  readonly key: string
  readonly code?: string | undefined
  readonly keyCode?: number | undefined
  readonly modifiers?: number | undefined
  readonly text?: string | undefined
}

export interface BrowserInlineImeProxyHandle {
  focusAtLocalPoint(localX: number, localY: number): void
  blur(): void
}

export interface InlineImeProxyRectStyle {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
  readonly fontSize: number
  readonly lineHeight: number
}

const STAGE_CLAMP_MARGIN = 4

const CONTROL_NAVIGATION_KEYS = new Set([
  'Enter',
  'Backspace',
  'Delete',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

const EDITING_SHORTCUT_KEYS = new Set(['a', 'z', 'y', 'x', 'c'])

function clampNumber(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.max(min, Math.min(max, value))
}

/**
 * Map a remote focused input/caret rect (in remote viewport CSS pixels) into local stage
 * coordinates using the exact same aspect-fit transform as the DOM highlight box, safely
 * clamped inside `[4, stageWidth - 4] × [4, stageHeight - 4]`. Falls back to the latest
 * local click coordinate when no editable remote rect has been reported yet.
 */
export function computeInlineImeProxyStyle(input: {
  readonly stageWidth: number
  readonly stageHeight: number
  readonly frameWidth: number
  readonly frameHeight: number
  readonly focusRect?: BrowserFocusedInputRect | undefined
  readonly fallbackPoint?: BrowserInlineImeAnchor | undefined
}): InlineImeProxyRectStyle {
  const stageWidth = Math.max(16, input.stageWidth || input.frameWidth || 720)
  const stageHeight = Math.max(16, input.stageHeight || input.frameHeight || 480)
  const maxLeft = Math.max(STAGE_CLAMP_MARGIN, stageWidth - STAGE_CLAMP_MARGIN)
  const maxTop = Math.max(STAGE_CLAMP_MARGIN, stageHeight - STAGE_CLAMP_MARGIN)

  const focusRect = input.focusRect
  if (focusRect?.editable && (focusRect.width > 0 || focusRect.height > 0)) {
    const painted = computeAspectFitViewportRect(stageWidth, stageHeight, input.frameWidth, input.frameHeight)
    const sx = input.frameWidth > 0 ? painted.renderWidth / input.frameWidth : 1
    const sy = input.frameHeight > 0 ? painted.renderHeight / input.frameHeight : 1
    const rawLeft = painted.offsetX + focusRect.x * sx
    const rawTop = painted.offsetY + focusRect.y * sy
    const rawWidth = Math.max(16, focusRect.width * sx)
    const rawHeight = Math.max(18, focusRect.height * sy)
    const left = Math.round(clampNumber(rawLeft, STAGE_CLAMP_MARGIN, maxLeft))
    const top = Math.round(clampNumber(rawTop, STAGE_CLAMP_MARGIN, maxTop))
    const width = Math.round(clampNumber(rawWidth, 2, Math.max(2, maxLeft - left)))
    const height = Math.round(clampNumber(rawHeight, 2, Math.max(2, maxTop - top)))
    const baseFont = focusRect.fontSize ?? 14
    const baseLine = focusRect.lineHeight ?? Math.round(baseFont * 1.35)
    return {
      left,
      top,
      width,
      height,
      fontSize: Math.round(clampNumber(baseFont * sy, 10, 48)),
      lineHeight: Math.round(clampNumber(baseLine * sy, 14, 64)),
    }
  }

  const anchorX = input.fallbackPoint?.x ?? STAGE_CLAMP_MARGIN
  const anchorY = input.fallbackPoint?.y ?? STAGE_CLAMP_MARGIN
  const left = Math.round(clampNumber(anchorX, STAGE_CLAMP_MARGIN, maxLeft))
  const top = Math.round(clampNumber(anchorY, STAGE_CLAMP_MARGIN, maxTop))
  return {
    left,
    top,
    width: Math.round(clampNumber(24, 2, Math.max(2, maxLeft - left))),
    height: Math.round(clampNumber(22, 2, Math.max(2, maxTop - top))),
    fontSize: 14,
    lineHeight: 20,
  }
}

export interface BrowserInlineImeProxyProps {
  readonly zh: boolean
  readonly enabled: boolean
  readonly stageWidth: number
  readonly stageHeight: number
  readonly frameDimensions: { readonly width: number; readonly height: number }
  readonly focusRect?: BrowserFocusedInputRect | undefined
  readonly fallbackPoint?: BrowserInlineImeAnchor | undefined
  readonly onInsertText: (text: string) => void
  readonly onKeyAction: (input: BrowserKeyboardInputPayload) => void
  readonly onReload?: ((options?: { readonly ignoreCache?: boolean | undefined }) => void) | undefined
  readonly proxyRef?: Ref<BrowserInlineImeProxyHandle> | undefined
}

/**
 * Visually transparent, in-place `<textarea>` positioned directly over the remote webpage's
 * focused input or caret inside `.cxb-stage`. Anchors native macOS/Windows Chinese & Japanese
 * IME candidate popups right under the webpage's actual input box while forwarding committed
 * text, pastes, editing shortcuts, and navigation keys over the low-latency CDP stream.
 */
export function BrowserInlineImeProxy({
  zh,
  enabled,
  stageWidth,
  stageHeight,
  frameDimensions,
  focusRect,
  fallbackPoint,
  onInsertText,
  onKeyAction,
  onReload,
  proxyRef,
}: BrowserInlineImeProxyProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)
  const lastCommittedRef = useRef<{ readonly text: string; readonly at: number } | null>(null)
  const [localAnchor, setLocalAnchor] = useState<BrowserInlineImeAnchor | undefined>(fallbackPoint)

  useEffect(() => {
    if (fallbackPoint) {
      setLocalAnchor(fallbackPoint)
    }
  }, [fallbackPoint])

  useEffect(() => {
    if (!enabled) {
      composingRef.current = false
      lastCommittedRef.current = null
      const el = textareaRef.current
      if (el) {
        el.value = ''
        if (typeof document !== 'undefined' && document.activeElement === el) {
          el.blur()
        }
      }
    }
  }, [enabled])

  const effectiveAnchor = localAnchor ?? fallbackPoint

  const rectStyle = useMemo(
    () =>
      computeInlineImeProxyStyle({
        stageWidth,
        stageHeight,
        frameWidth: frameDimensions.width,
        frameHeight: frameDimensions.height,
        focusRect,
        fallbackPoint: effectiveAnchor,
      }),
    [effectiveAnchor, focusRect, frameDimensions.height, frameDimensions.width, stageHeight, stageWidth],
  )

  useImperativeHandle(
    proxyRef,
    () => ({
      focusAtLocalPoint(localX: number, localY: number) {
        if (!enabled) return
        const nextAnchor = { x: localX, y: localY }
        setLocalAnchor(nextAnchor)
        const el = textareaRef.current
        if (!el) return
        const immediate = computeInlineImeProxyStyle({
          stageWidth,
          stageHeight,
          frameWidth: frameDimensions.width,
          frameHeight: frameDimensions.height,
          fallbackPoint: nextAnchor,
        })
        el.style.left = `${immediate.left}px`
        el.style.top = `${immediate.top}px`
        el.style.width = `${immediate.width}px`
        el.style.height = `${immediate.height}px`
        el.focus({ preventScroll: true })
      },
      blur() {
        composingRef.current = false
        lastCommittedRef.current = null
        const el = textareaRef.current
        if (!el) return
        el.value = ''
        if (typeof document !== 'undefined' && document.activeElement === el) {
          el.blur()
        }
      },
    }),
    [enabled, frameDimensions.height, frameDimensions.width, stageHeight, stageWidth],
  )

  if (!enabled) return null

  const handleCompositionStart = (_event: ReactCompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = true
  }

  const handleCompositionEnd = (event: ReactCompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false
    const el = event.currentTarget
    const committed = event.data || el.value
    el.value = ''
    if (committed) {
      lastCommittedRef.current = { text: committed, at: Date.now() }
      onInsertText(committed)
    }
  }

  const handleInput = (event: ReactFormEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent as InputEvent | Event
    const isComposing = 'isComposing' in native && Boolean(native.isComposing)
    if (composingRef.current || isComposing) return
    const el = event.currentTarget
    const value = el.value
    if (!value) return
    el.value = ''
    const inputType = 'inputType' in native ? native.inputType : undefined
    const last = lastCommittedRef.current
    if (last && last.text === value && Date.now() - last.at < 30 && inputType === 'insertFromComposition') {
      lastCommittedRef.current = null
      return
    }
    lastCommittedRef.current = null
    onInsertText(value)
  }

  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    event.preventDefault()
    const text = event.clipboardData?.getData('text/plain') ?? ''
    event.currentTarget.value = ''
    if (text) {
      onInsertText(text)
    }
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent
    if (composingRef.current || native.isComposing || event.keyCode === 229 || event.key === 'Process') {
      return
    }
    const modifiers = (event.altKey ? 1 : 0)
      | (event.ctrlKey ? 2 : 0)
      | (event.metaKey ? 4 : 0)
      | (event.shiftKey ? 8 : 0)
    const hasPrimaryMod = event.metaKey || event.ctrlKey

    if (event.key === 'F5' && !event.altKey && !event.metaKey && onReload) {
      event.preventDefault()
      event.stopPropagation()
      onReload({ ignoreCache: event.ctrlKey || event.shiftKey })
      return
    }

    if (hasPrimaryMod && !event.altKey) {
      const lower = event.key.toLowerCase()
      if (lower === 'r' && onReload) {
        event.preventDefault()
        event.stopPropagation()
        onReload({ ignoreCache: event.shiftKey })
        return
      }
      // Let native paste fire so onPaste reads local clipboard and forwards insertText.
      if (lower === 'v') return
      if (EDITING_SHORTCUT_KEYS.has(lower)) {
        event.preventDefault()
        onKeyAction({
          key: event.key,
          code: event.code || undefined,
          keyCode: event.keyCode || undefined,
          modifiers,
        })
        return
      }
    }

    if (CONTROL_NAVIGATION_KEYS.has(event.key)) {
      event.preventDefault()
      onKeyAction({
        key: event.key,
        code: event.code || undefined,
        keyCode: event.keyCode || undefined,
        modifiers,
        ...(event.key === 'Enter' && !hasPrimaryMod && !event.altKey ? { text: '\r' } : {}),
      })
    }
  }

  return (
    <textarea
      ref={textareaRef}
      className="cxb-ime-proxy"
      data-browser-ime-proxy="true"
      data-ime-editable={focusRect?.editable ? 'true' : 'false'}
      tabIndex={-1}
      aria-label={zh ? '远程网页输入框' : 'Remote webpage text input'}
      autoCapitalize="off"
      autoCorrect="off"
      autoComplete="off"
      spellCheck={false}
      style={{
        left: `${rectStyle.left}px`,
        top: `${rectStyle.top}px`,
        width: `${rectStyle.width}px`,
        height: `${rectStyle.height}px`,
        fontSize: `${rectStyle.fontSize}px`,
        lineHeight: `${rectStyle.lineHeight}px`,
      }}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      onInput={handleInput}
      onPaste={handlePaste}
      onKeyDown={handleKeyDown}
    />
  )
}
