import React, { act } from 'react'
import { readFile } from 'node:fs/promises'
import { createRoot, type Root } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cordisXSharedModuleSource } from '../packages/cli/src/launcher/react-virtual-modules.js'
import { MessageComposer } from '../packages/cli/src/renderer/host-ui/MessageComposer.js'
import { SHARED_REACT_STYLES } from '../packages/cli/src/renderer/react-runtime.js'
import type { MarkdownEditorHandle, MessageComposerProps } from '../packages/cli/src/ui.js'

const shikitor = vi.hoisted(() => ({ create: vi.fn() }))
vi.mock('@shikitor/core', () => ({ create: shikitor.create, definePlugin: <T,>(plugin: T) => plugin }))
vi.mock('@shikitor/core/index.css', () => ({ default: '.shikitor{position:relative}' }))
vi.mock(
  '../packages/cli/src/renderer/host-ui/public-markdown-editor.css',
  () => ({ default: '.cxr-markdown-editor{position:relative}' }),
)

const globals = new Map<string, unknown>()
let root: Root | undefined
let dom: JSDOM | undefined
const editors: Array<{
  value: string
  options: Record<string, unknown>
  element: HTMLElement
  dispose: ReturnType<typeof vi.fn>
  updateOptions: ReturnType<typeof vi.fn>
}> = []

async function mount(initial: Partial<MessageComposerProps> = {}) {
  dom = new JSDOM('<!doctype html><html data-theme="dark"><body><div id="root"></div></body></html>', {
    url: 'https://host.invalid/',
  })
  const view = dom.window
  Object.defineProperties(view.HTMLElement.prototype, {
    attachEvent: { configurable: true, value() {} },
    detachEvent: { configurable: true, value() {} },
  })
  Object.defineProperties(view, {
    requestAnimationFrame: { value: (callback: FrameRequestCallback) => view.setTimeout(() => callback(0), 0) },
    cancelAnimationFrame: { value: (id: number) => view.clearTimeout(id) },
    matchMedia: { value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
  })
  for (
    const [key, value] of Object.entries({
      window: view,
      document: view.document,
      HTMLElement: view.HTMLElement,
      HTMLTextAreaElement: view.HTMLTextAreaElement,
      Node: view.Node,
      Element: view.Element,
      MutationObserver: view.MutationObserver,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
  ) {
    globals.set(key, Reflect.get(globalThis, key))
    Reflect.set(globalThis, key, value)
  }
  shikitor.create.mockImplementation(async (input: HTMLTextAreaElement, options: Record<string, unknown>) => {
    const element = view.document.createElement('div')
    element.className = 'shikitor shikitor--attached'
    input.before(element)
    const editor = {
      value: input.value,
      options,
      element,
      dispose: vi.fn(() => element.remove()),
      updateOptions: vi.fn((update: (options: Record<string, unknown>) => Record<string, unknown>) => {
        editor.options = update(editor.options)
        return Promise.resolve()
      }),
      [Symbol.dispose]() {
        editor.dispose()
      },
    }
    editors.push(editor)
    return editor
  })

  root = createRoot(view.document.getElementById('root')!)
  const editorRef = React.createRef<MarkdownEditorHandle>()
  let props: MessageComposerProps = {
    value: '',
    onValueChange: vi.fn(),
    onSubmit: vi.fn(),
    editorRef,
    ...initial,
  }
  const render = async (next: Partial<MessageComposerProps> = {}) => {
    props = { ...props, ...next }
    await act(async () => {
      root!.render(<MessageComposer {...props} />)
    })
    // Wait deterministically for React.lazy(PublicMarkdownEditor) + shikitor.create to resolve.
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const textarea = view.document.querySelector<HTMLTextAreaElement>('.cxr-markdown-editor__input')
      if (textarea !== null && !textarea.readOnly && editors.length > 0) break
      await act(async () => {
        await new Promise(resolve => view.setTimeout(resolve, 10))
      })
    }
  }
  await render()
  return {
    editorRef,
    render,
    view,
    get props() {
      return props
    },
    get input() {
      return view.document.querySelector<HTMLTextAreaElement>('.cxr-markdown-editor__input')!
    },
    get sendButton() {
      return view.document.querySelector<HTMLButtonElement>('.cxr-message-composer__send')!
    },
  }
}

afterEach(async () => {
  if (root !== undefined) await act(async () => root!.unmount())
  root = undefined
  dom?.window.close()
  dom = undefined
  for (const [key, value] of globals) {
    if (value === undefined) Reflect.deleteProperty(globalThis, key)
    else Reflect.set(globalThis, key, value)
  }
  globals.clear()
  editors.splice(0)
  vi.clearAllMocks()
})

describe('public MessageComposer', () => {
  it('is exported on cordisx/ui and ships native Conversations composer styles in SHARED_REACT_STYLES', async () => {
    expect(cordisXSharedModuleSource('cordisx/ui')).toContain(
      'export const MessageComposer = runtime.ui.MessageComposer;',
    )
    const css = await readFile(
      new URL('../packages/cli/src/renderer/host-ui/message-composer.css', import.meta.url),
      'utf8',
    )
    expect(SHARED_REACT_STYLES).toContain('.cxr-message-composer__card')
    expect(css).toContain('--cxr-composer-radius: 16px;')
    expect(css).toContain('var(--cx-surface-raised')
    expect(css).toContain('var(--cx-border')
    expect(css).toContain('.cxr-message-composer__card:focus-within')
    expect(css).toContain('.cxr-message-composer__send')
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    expect(css).toContain('@media (forced-colors: active)')
  })

  it('mounts Shikitor MarkdownEditor in embedded mode and forwards editor handle & options', async () => {
    const ui = await mount({
      value: 'hello **world**',
      placeholder: 'Ask anything...',
      'aria-label': 'Channel message',
      maxLength: 500,
      minRows: 2,
      maxHeight: 160,
    })

    expect(shikitor.create).toHaveBeenCalledTimes(1)
    expect(editors[0].options).toMatchObject({
      language: 'markdown',
      placeholder: 'Ask anything...',
      readOnly: false,
    })
    const editorRoot = ui.view.document.querySelector('.cxr-markdown-editor')!
    expect(editorRoot.getAttribute('data-embedded')).toBe('true')
    expect(ui.view.document.querySelectorAll('textarea')).toHaveLength(1)
    expect(ui.input.getAttribute('aria-label')).toBe('Channel message')
    expect(ui.input.maxLength).toBe(500)
    expect(ui.input.rows).toBe(2)

    await act(async () => {
      ui.editorRef.current!.focus()
      ui.editorRef.current!.setSelection(0, 5)
    })
    expect(ui.view.document.activeElement).toBe(ui.input)
    expect(ui.editorRef.current!.getSelection()).toEqual({ start: 0, end: 5 })
  })

  it('submits on Enter, inserts newline on Shift+Enter, and ignores IME composition Enter', async () => {
    const onSubmit = vi.fn()
    const onValueChange = vi.fn()
    const ui = await mount({ value: 'hello', onSubmit, onValueChange })

    // Plain Enter submits and prevents stray newline
    const enterEvent = new ui.view.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(async () => {
      ui.input.dispatchEvent(enterEvent)
    })
    expect(enterEvent.defaultPrevented).toBe(true)
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // Shift+Enter inserts newline and does NOT submit
    ui.input.setSelectionRange(2, 2)
    await act(async () => {
      ui.input.dispatchEvent(
        new ui.view.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }),
      )
    })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(ui.input.value).toBe('he\nllo')
    expect(onValueChange).toHaveBeenCalledWith('he\nllo')

    // Native isComposing Enter does NOT submit
    await act(async () => {
      ui.input.dispatchEvent(
        new ui.view.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
      )
    })
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // compositionstart..compositionend Enter does NOT submit
    await act(async () => {
      ui.input.dispatchEvent(new ui.view.CompositionEvent('compositionstart', { bubbles: true }))
    })
    await act(async () => {
      ui.input.dispatchEvent(new ui.view.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await act(async () => {
      ui.input.dispatchEvent(new ui.view.CompositionEvent('compositionend', { bubbles: true }))
    })
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // After composition ends, Enter submits again
    await act(async () => {
      ui.input.dispatchEvent(new ui.view.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(onSubmit).toHaveBeenCalledTimes(2)
  })

  it('lets consumer onKeyDown intercept Enter and supports mod-enter submitShortcut', async () => {
    const onSubmit = vi.fn()
    const onKeyDown = vi.fn((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      event.preventDefault()
    })
    const ui = await mount({ value: 'hello', onSubmit, onKeyDown })

    await act(async () => {
      ui.input.dispatchEvent(new ui.view.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(onKeyDown).toHaveBeenCalledTimes(1)
    expect(onSubmit).not.toHaveBeenCalled()

    await ui.render({ onKeyDown: undefined, submitShortcut: 'mod-enter' })
    const plainEnter = new ui.view.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(async () => {
      ui.input.dispatchEvent(plainEnter)
    })
    expect(plainEnter.defaultPrevented).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()

    const modEnter = new ui.view.KeyboardEvent('keydown', {
      key: 'Enter',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      ui.input.dispatchEvent(modEnter)
    })
    expect(modEnter.defaultPrevented).toBe(true)
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('handles empty, disabled, submitting, and explicit submitDisabled states on the ↑ send button', async () => {
    const onSubmit = vi.fn()
    const ui = await mount({
      value: '   ',
      onSubmit,
      submitLabel: 'Send message',
      submitTitle: 'Send message (Enter)',
    })

    // Empty/whitespace disables send button
    expect(ui.sendButton.disabled).toBe(true)
    expect(ui.sendButton.getAttribute('aria-label')).toBe('Send message')
    expect(ui.sendButton.getAttribute('title')).toBe('Send message (Enter)')
    expect(ui.sendButton.getAttribute('data-composer-action')).toBe('send')

    // Pressing Enter while empty prevents newline and does not submit
    const emptyEnter = new ui.view.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(async () => {
      ui.input.dispatchEvent(emptyEnter)
    })
    expect(emptyEnter.defaultPrevented).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()

    // Explicit submitDisabled=false allows sending even with empty text (e.g. attachments)
    await ui.render({ submitDisabled: false })
    expect(ui.sendButton.disabled).toBe(false)
    await act(async () => {
      ui.sendButton.click()
    })
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // Non-empty text with default submitDisabled enables send
    await ui.render({ value: 'Hi there', submitDisabled: undefined })
    expect(ui.sendButton.disabled).toBe(false)
    await act(async () => {
      ui.sendButton.click()
    })
    expect(onSubmit).toHaveBeenCalledTimes(2)

    // Submitting state renders spinner, sets aria-busy, disables editor & button
    await ui.render({ submitting: true })
    const rootEl = ui.view.document.querySelector('.cxr-message-composer')!
    expect(rootEl.getAttribute('data-submitting')).toBe('true')
    expect(rootEl.getAttribute('data-disabled')).toBe('true')
    expect(ui.input.disabled).toBe(true)
    expect(ui.sendButton.disabled).toBe(true)
    expect(ui.sendButton.getAttribute('aria-busy')).toBe('true')
    expect(ui.sendButton.getAttribute('data-composer-action')).toBe('pending')
    expect(ui.sendButton.querySelector('.cxr-message-composer__spinner')).not.toBeNull()

    // Disabled state disables editor & button without spinner
    await ui.render({ submitting: false, disabled: true })
    expect(rootEl.getAttribute('data-submitting')).toBeNull()
    expect(rootEl.getAttribute('data-disabled')).toBe('true')
    expect(ui.input.disabled).toBe(true)
    expect(ui.sendButton.disabled).toBe(true)
    expect(ui.sendButton.querySelector('.cxr-message-composer__spinner')).toBeNull()
  })

  it('renders topSlot, leadingActions, trailingActions, and footerSlot cleanly and omits unused slots', async () => {
    const ui = await mount({ value: 'Draft' })
    expect(ui.view.document.querySelector('.cxr-message-composer__top')).toBeNull()
    expect(ui.view.document.querySelector('.cxr-message-composer__footer')).toBeNull()

    await ui.render({
      topSlot: <div data-testid="reply-strip">Replying to Alice</div>,
      leadingActions: <button type="button" data-testid="bot-badge">Feishu Bot</button>,
      trailingActions: <span data-testid="char-count">5/4000</span>,
      footerSlot: <div data-testid="workspace-bar">Workspace: ~/repo</div>,
      dragActive: true,
    })

    const card = ui.view.document.querySelector('.cxr-message-composer__card')!
    const top = card.querySelector('.cxr-message-composer__top')!
    const editor = card.querySelector('.cxr-message-composer__editor')!
    const toolbar = card.querySelector('.cxr-message-composer__toolbar')!
    const footer = ui.view.document.querySelector('.cxr-message-composer__footer')!

    expect(top.textContent).toBe('Replying to Alice')
    // Top slot sits inside the card before the editor
    expect(top.compareDocumentPosition(editor) & ui.view.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(toolbar.querySelector('.cxr-message-composer__leading')?.textContent).toBe('Feishu Bot')
    expect(toolbar.querySelector('.cxr-message-composer__trailing')?.textContent).toContain('5/4000')
    expect(toolbar.querySelector('.cxr-message-composer__send')).not.toBeNull()
    expect(footer.textContent).toBe('Workspace: ~/repo')
    expect(ui.view.document.querySelector('.cxr-message-composer')?.getAttribute('data-drag-active')).toBe('true')
  })

  it('allows overriding the primary submit control via submitAction', async () => {
    const ui = await mount({
      value: '',
      submitAction: <button type="button" data-testid="custom-stop">Stop</button>,
    })
    expect(ui.view.document.querySelector('.cxr-message-composer__send')).toBeNull()
    expect(ui.view.document.querySelector('[data-testid="custom-stop"]')?.textContent).toBe('Stop')
  })
})
