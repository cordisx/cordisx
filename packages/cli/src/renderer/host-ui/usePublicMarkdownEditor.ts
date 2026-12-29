import { create, type Shikitor } from '@shikitor/core'
import * as React from 'react'
import { createImeCompositionGuard, type ImeCompositionGuard } from '../../ime-composition.js'
import type { MarkdownEditorProps } from '../../ui.js'
import { resolveHostTheme } from '../host-theme.js'
import {
  type AttachedCaretGeometryController,
  type CaretInlineReplacementSpan,
  installAttachedCaretGeometry,
  rebaseInlineReplacementsForLiveValue,
} from './markdown-editor-caret-geometry.js'
import { createMarkdownEditorInlinePlugin } from './markdown-editor-inline-plugin.js'
import {
  inlineReplacementSignature,
  resolveEditorFontMetrics,
  type SanitizedInlineReplacement,
  sanitizeInlineReplacements,
  toShikitorInlineReplacements,
} from './markdown-editor-inline-replacements.js'
import { acquireMarkdownEditorStyles, syncMarkdownEditorMetrics } from './public-markdown-editor-style.js'

function resolveMaxHeightPx(
  maxHeight: number | string | undefined,
  input: HTMLTextAreaElement,
  view: Window,
  lineHeight: number,
  padding: number,
  borders: number,
  minimum: number,
): number {
  const defaultMaximum = Math.max(minimum, lineHeight * 6 + padding + borders)
  if (maxHeight === undefined) return defaultMaximum
  if (typeof maxHeight === 'number') {
    return Number.isFinite(maxHeight) && maxHeight > 0 ? Math.max(minimum, maxHeight) : defaultMaximum
  }
  const trimmed = maxHeight.trim()
  if (trimmed === '') return defaultMaximum
  const pxMatch = /^(\d+(?:\.\d+)?)px$/iu.exec(trimmed)
  if (pxMatch?.[1] !== undefined) return Math.max(minimum, Number.parseFloat(pxMatch[1]))
  const remMatch = /^(\d+(?:\.\d+)?)rem$/iu.exec(trimmed)
  if (remMatch?.[1] !== undefined) {
    const rootFontSize = Number.parseFloat(view.getComputedStyle(input.ownerDocument.documentElement).fontSize) || 16
    return Math.max(minimum, Number.parseFloat(remMatch[1]) * rootFontSize)
  }
  const emMatch = /^(\d+(?:\.\d+)?)em$/iu.exec(trimmed)
  if (emMatch?.[1] !== undefined) {
    const fontSize = Number.parseFloat(view.getComputedStyle(input).fontSize) || 16
    return Math.max(minimum, Number.parseFloat(emMatch[1]) * fontSize)
  }
  const previousMaxHeight = input.style.maxHeight
  input.style.maxHeight = trimmed
  const computed = view.getComputedStyle(input).maxHeight
  input.style.maxHeight = previousMaxHeight
  const computedPx = /^(\d+(?:\.\d+)?)px$/iu.exec(computed.trim())
  return computedPx?.[1] !== undefined ? Math.max(minimum, Number.parseFloat(computedPx[1])) : defaultMaximum
}

/** Retain the resident textarea's native editing/IME while Shikitor paints Markdown. */
export function usePublicMarkdownEditor(props: MarkdownEditorProps) {
  const inputRef = React.useRef<HTMLTextAreaElement>(null)
  const editorRef = React.useRef<Shikitor | undefined>(undefined)
  const latest = React.useRef(props)
  const reported = React.useRef(props.value)
  const measureRef = React.useRef<(() => void) | undefined>(undefined)
  const syncInlineRef = React.useRef<(() => void) | undefined>(undefined)
  const syncCaretRef = React.useRef<(() => void) | undefined>(undefined)
  const imeGuardRef = React.useRef<ImeCompositionGuard | undefined>(undefined)
  imeGuardRef.current ??= createImeCompositionGuard()
  latest.current = props
  const publishValue = React.useCallback((value: string) => {
    if (latest.current.disabled || reported.current === value) return
    reported.current = value
    latest.current.onValueChange(value)
    measureRef.current?.()
  }, [])

  React.useLayoutEffect(() => {
    const input = inputRef.current
    if (input === null) return
    const document = input.ownerDocument
    const view = document.defaultView
    const releaseStyles = acquireMarkdownEditorStyles(document)
    const abort = new AbortController()
    let active = true
    let editor: Shikitor | undefined
    let caretGeometry: AttachedCaretGeometryController | undefined
    let renderModeObserver: MutationObserver | undefined
    let frame: number | undefined
    let appliedInlineSignature = ''
    let appliedInlineValue = ''
    let appliedInlineSpans: readonly CaretInlineReplacementSpan[] = []
    const theme = () => {
      const override = input.closest<HTMLElement>('[data-cordisx-app-theme]')?.dataset.cordisxAppTheme
      return (override === 'dark' || override === 'light' ? override : resolveHostTheme(document).theme) === 'dark'
        ? 'github-dark' as const
        : 'github-light' as const
    }
    const nativeText = () => {
      if (editor?.element.dataset.shikitorRenderMode === 'less-dom') input.dataset.cordisxEditorNativeText = 'true'
      else delete input.dataset.cordisxEditorNativeText
    }
    const measure = () => {
      if (!active || view === null) return
      const metrics = view.getComputedStyle(input)
      const lineHeight = Number.parseFloat(metrics.lineHeight) || 22
      const number = (value: string) => Number.parseFloat(value) || 0
      const padding = number(metrics.paddingTop) + number(metrics.paddingBottom)
      const borders = number(metrics.borderTopWidth) + number(metrics.borderBottomWidth)
      input.style.height = 'auto'
      const output = editor?.element.querySelector<HTMLElement>('.shikitor-output')
      const outputLines = output?.dataset.renderKind === 'html'
        ? output.querySelector<HTMLElement>('.shikitor-output-lines')
        : null
      const renderedOutputHeight =
        outputLines !== null && editor?.element.classList.contains('shikitor--inline-replacement-active')
          ? outputLines.getBoundingClientRect().height
          : 0
      const minRows = Math.max(
        1,
        Number.isFinite(latest.current.minRows) ? Math.trunc(latest.current.minRows!) : 1,
      )
      const minimum = lineHeight * minRows + padding + borders
      const content = renderedOutputHeight > 0
        ? Math.max(renderedOutputHeight + padding, lineHeight * minRows + padding)
        : input.scrollHeight
      const maximum = resolveMaxHeightPx(
        latest.current.maxHeight,
        input,
        view,
        lineHeight,
        padding,
        borders,
        minimum,
      )
      const overflowY = content + borders > maximum + 1 ? 'auto' : 'hidden'
      input.style.height = `${Math.ceil(Math.min(Math.max(content + borders, minimum), maximum))}px`
      input.style.overflowY = overflowY
      if (overflowY === 'hidden' && input.scrollTop !== 0) input.scrollTop = 0
      if (editor !== undefined) syncMarkdownEditorMetrics(input, editor)
      caretGeometry?.sync()
    }
    const queueMeasure = () => {
      if (!active || view === null) return
      if (frame !== undefined) view.cancelAnimationFrame(frame)
      frame = view.requestAnimationFrame(() => {
        frame = undefined
        measure()
      })
    }
    measureRef.current = queueMeasure
    const inlinePlugin = createMarkdownEditorInlinePlugin(() => ({
      onHover: latest.current.onInlineReplacementHover,
      onClick: latest.current.onInlineReplacementClick,
      onRemove: latest.current.onInlineReplacementRemove,
      onValueChange: publishValue,
      onLayoutChange: queueMeasure,
    }))
    const toCaretSpans = (
      sourceValue: string,
      items: readonly SanitizedInlineReplacement[],
    ): readonly CaretInlineReplacementSpan[] =>
      items.map(item => ({
        start: item.start,
        end: item.end,
        inlineSize: item.inlineSize,
        blockSize: item.blockSize,
        sourceText: sourceValue.slice(item.start, item.end),
      }))
    const resolveInlineState = () => {
      const sanitized = sanitizeInlineReplacements(
        latest.current.value,
        latest.current.inlineReplacements,
        resolveEditorFontMetrics(input),
        document,
      )
      const inlineReplacements = toShikitorInlineReplacements(sanitized)
      return {
        signature: inlineReplacementSignature(sanitized),
        inlineReplacements,
        caretSpans: toCaretSpans(latest.current.value, sanitized),
        value: latest.current.value,
        plugins: inlineReplacements === undefined ? [] : [inlinePlugin],
      }
    }
    const getLiveInlineSpans = (liveValue: string): readonly CaretInlineReplacementSpan[] => {
      if (liveValue === latest.current.value) {
        if (liveValue === appliedInlineValue && appliedInlineSpans.length > 0) return appliedInlineSpans
        const sanitized = sanitizeInlineReplacements(
          liveValue,
          latest.current.inlineReplacements,
          resolveEditorFontMetrics(input),
          document,
        )
        return toCaretSpans(liveValue, sanitized)
      }
      const baseValue = appliedInlineSpans.length > 0 ? appliedInlineValue : latest.current.value
      const baseSpans = appliedInlineSpans.length > 0
        ? appliedInlineSpans
        : toCaretSpans(
          latest.current.value,
          sanitizeInlineReplacements(
            latest.current.value,
            latest.current.inlineReplacements,
            resolveEditorFontMetrics(input),
            document,
          ),
        )
      return rebaseInlineReplacementsForLiveValue(liveValue, baseValue, baseSpans)
    }
    const markUnavailable = () => {
      if (active) input.dataset.cordisxEditorFallback = 'true'
    }
    const updateOptions = () => {
      if (editor === undefined) return
      const inlineState = resolveInlineState()
      appliedInlineSignature = inlineState.signature
      appliedInlineValue = inlineState.value
      appliedInlineSpans = inlineState.caretSpans
      void editor.updateOptions(current => {
        const { inlineReplacements: _prev, ...rest } = current
        return {
          ...rest,
          placeholder: latest.current.placeholder ?? '',
          readOnly: latest.current.disabled === true,
          theme: theme(),
          ...(inlineState.inlineReplacements !== undefined
            ? { inlineReplacements: inlineState.inlineReplacements }
            : {}),
          plugins: inlineState.plugins,
        }
      }).catch(markUnavailable)
      nativeText()
      caretGeometry?.sync()
      queueMeasure()
    }
    const syncInlineOptions = () => {
      if (editor === undefined) return
      const inlineState = resolveInlineState()
      appliedInlineValue = inlineState.value
      appliedInlineSpans = inlineState.caretSpans
      if (inlineState.signature === appliedInlineSignature) {
        caretGeometry?.sync()
        return
      }
      appliedInlineSignature = inlineState.signature
      void editor.updateOptions(current => {
        const { inlineReplacements: _prev, ...rest } = current
        return {
          ...rest,
          ...(inlineState.inlineReplacements !== undefined
            ? { inlineReplacements: inlineState.inlineReplacements }
            : {}),
          plugins: inlineState.plugins,
        }
      }).catch(markUnavailable)
      caretGeometry?.sync()
      queueMeasure()
    }
    syncInlineRef.current = syncInlineOptions
    // Track native IME composition lifecycle on the resident textarea so macOS
    // active-composition and post-compositionend confirming Enter keydowns are
    // guarded consistently before Shikitor/native and consumer handlers run.
    const imeGuard = imeGuardRef.current!
    const onCompositionStart = (event: CompositionEvent) => {
      imeGuard.onCompositionStart(event)
    }
    const onCompositionUpdate = (event: CompositionEvent) => {
      imeGuard.onCompositionUpdate(event)
    }
    const onCompositionEnd = (event: CompositionEvent) => {
      imeGuard.onCompositionEnd(event)
    }
    const onKeyUp = (event: KeyboardEvent) => {
      imeGuard.onKeyUp(event)
    }
    const onBlur = () => {
      imeGuard.reset()
    }
    const onPointerDown = () => {
      imeGuard.onPointerDown()
    }
    input.addEventListener('compositionstart', onCompositionStart, true)
    input.addEventListener('compositionupdate', onCompositionUpdate, true)
    input.addEventListener('compositionend', onCompositionEnd, true)
    input.addEventListener('keyup', onKeyUp, true)
    input.addEventListener('blur', onBlur, true)
    input.addEventListener('pointerdown', onPointerDown, true)
    // Preserve the old adapter's explicit Shift+Enter line-break behavior before
    // Shikitor/native listeners; this layer does not own any submit shortcut.
    const insertLineBreak = (event: KeyboardEvent) => {
      if (imeGuard.onKeyDown(event)) return
      if (
        event.defaultPrevented || event.key !== 'Enter' || !event.shiftKey
        || input.disabled
      ) {
        return
      }
      event.preventDefault()
      event.stopImmediatePropagation()
      input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end')
      publishValue(input.value)
      if (view !== null) {
        input.dispatchEvent(new view.InputEvent('input', { bubbles: true, inputType: 'insertLineBreak' }))
        document.dispatchEvent(new view.Event('selectionchange'))
      }
      caretGeometry?.sync()
      queueMeasure()
    }
    input.addEventListener('keydown', insertLineBreak, true)
    const Observer = view?.MutationObserver
    const themeObserver = Observer === undefined ? undefined : new Observer(updateOptions)
    const observeTheme = (element: Element | null) => {
      if (element !== null) {
        themeObserver?.observe(element, {
          attributes: true,
          attributeFilter: [
            'data-cordisx-app-theme',
            'data-theme',
            'data-color-theme',
            'data-color-scheme',
            'class',
            'style',
          ],
        })
      }
    }
    observeTheme(document.documentElement)
    observeTheme(document.body)
    const themeRoot = input.closest('[data-cordisx-app-theme]')
    if (themeRoot !== document.documentElement && themeRoot !== document.body) observeTheme(themeRoot)
    const media = view?.matchMedia?.('(prefers-color-scheme: dark)')
    media?.addEventListener?.('change', updateOptions)
    const Resize = view?.ResizeObserver
    const resizeObserver = Resize === undefined ? undefined : new Resize(queueMeasure)
    if (input.parentElement !== null) resizeObserver?.observe(input.parentElement)
    view?.addEventListener('resize', queueMeasure)
    measure()
    const initialInline = resolveInlineState()
    appliedInlineSignature = initialInline.signature
    appliedInlineValue = initialInline.value
    appliedInlineSpans = initialInline.caretSpans
    void create(input, {
      value: latest.current.value,
      language: 'markdown',
      theme: theme(),
      lineNumbers: 'off',
      highlightCurrentLine: false,
      hideSelfCursorUsername: true,
      placeholder: latest.current.placeholder ?? '',
      readOnly: latest.current.disabled === true,
      ...(initialInline.inlineReplacements !== undefined
        ? { inlineReplacements: initialInline.inlineReplacements }
        : {}),
      plugins: initialInline.plugins,
      onChange: value => {
        queueMicrotask(() => {
          // Reject late values from a previous render of the same editor.
          if (active && input.value === value) publishValue(value)
        })
      },
    }, { abort: abort.signal }).then(created => {
      if (!active) {
        created[Symbol.dispose]()
        return
      }
      editor = created
      editorRef.current = created
      delete input.dataset.cordisxEditorFallback
      if (created.value !== latest.current.value) created.value = latest.current.value
      caretGeometry = installAttachedCaretGeometry(input, created, {
        getInlineReplacements: getLiveInlineSpans,
      })
      syncCaretRef.current = caretGeometry.sync
      if (Observer !== undefined) {
        renderModeObserver = new Observer(nativeText)
        renderModeObserver.observe(created.element, {
          attributes: true,
          attributeFilter: ['data-shikitor-render-mode'],
        })
      }
      updateOptions()
    }).catch(markUnavailable)
    return () => {
      active = false
      measureRef.current = undefined
      syncInlineRef.current = undefined
      syncCaretRef.current = undefined
      themeObserver?.disconnect()
      renderModeObserver?.disconnect()
      resizeObserver?.disconnect()
      media?.removeEventListener?.('change', updateOptions)
      view?.removeEventListener('resize', queueMeasure)
      if (frame !== undefined) view?.cancelAnimationFrame(frame)
      input.removeEventListener('keydown', insertLineBreak, true)
      input.removeEventListener('compositionstart', onCompositionStart, true)
      input.removeEventListener('compositionupdate', onCompositionUpdate, true)
      input.removeEventListener('compositionend', onCompositionEnd, true)
      input.removeEventListener('keyup', onKeyUp, true)
      input.removeEventListener('blur', onBlur, true)
      input.removeEventListener('pointerdown', onPointerDown, true)
      imeGuard.reset()
      abort.abort()
      caretGeometry?.dispose()
      editor?.[Symbol.dispose]()
      if (editorRef.current === editor) editorRef.current = undefined
      releaseStyles()
    }
  }, [publishValue])

  React.useLayoutEffect(() => {
    reported.current = props.value
    const editor = editorRef.current
    if (editor !== undefined && editor.value !== props.value) editor.value = props.value
    syncInlineRef.current?.()
    syncCaretRef.current?.()
    measureRef.current?.()
  }, [props.value, props.inlineReplacements, props.minRows, props.maxHeight])
  React.useEffect(() => {
    const editor = editorRef.current
    if (editor === undefined) return
    void editor.updateOptions(current => ({
      ...current,
      placeholder: props.placeholder ?? '',
      readOnly: props.disabled === true,
    }))
      .catch(() => {
        if (inputRef.current !== null) inputRef.current.dataset.cordisxEditorFallback = 'true'
      })
  }, [props.disabled, props.placeholder])
  return { inputRef, publishValue, imeGuardRef }
}
