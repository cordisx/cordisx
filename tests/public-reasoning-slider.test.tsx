import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cordisXSharedModuleSource } from '../packages/cli/src/launcher/react-virtual-modules.js'

const globals = Object.fromEntries(
  [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'IS_REACT_ACT_ENVIRONMENT',
  ].map(key => [key, Reflect.get(globalThis, key)]),
)

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.test/',
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  })
  Object.defineProperty(dom.window.document, 'hidden', { configurable: true, value: false })
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

afterEach(() => {
  globalThis.__cordisxSharedReactRuntime?.dispose()
  Object.assign(globalThis, globals)
})

describe('public cordisx/ui ReasoningSlider (JSDOM unit checks)', () => {
  it('exports ReasoningSlider through shared virtual modules and bundles Codex slider styles', async () => {
    const dom = installDom()
    try {
      vi.resetModules()
      const { SHARED_REACT_STYLES } = await import('../packages/cli/src/renderer/react-runtime.js')
      const uiSource = cordisXSharedModuleSource('cordisx/ui')
      expect(uiSource).toContain('export const ReasoningSlider = runtime.ui.ReasoningSlider;')
      expect(SHARED_REACT_STYLES).toContain('.cxmp-reasoning')
      expect(SHARED_REACT_STYLES).toContain('color-scheme:light')
      expect(SHARED_REACT_STYLES).toContain('color-scheme:dark')
      expect(SHARED_REACT_STYLES).toContain('prefers-reduced-motion:reduce')
    } finally {
      dom.window.close()
    }
  })

  it('renders provider default and advertised stops, commits input selection after JSDOM setup, and gates hot state on fast', async () => {
    const dom = installDom()
    vi.resetModules()
    const [React, { createRoot }, { installSharedReactRuntime }] = await Promise.all([
      import('react'),
      import('react-dom/client'),
      import('../packages/cli/src/renderer/react-runtime.js'),
    ])
    const { act } = React
    const runtime = installSharedReactRuntime(dom.window.document)
    const { ReasoningSlider } = runtime.ui
    const onChange = vi.fn()
    const options = [
      { value: '', label: 'Provider default' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    ] as const
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () =>
        root.render(
          React.createElement(ReasoningSlider, {
            'aria-label': 'Reasoning effort',
            options,
            value: '',
            onChange,
          }),
        )
      )
      const sliderWrap = dom.window.document.querySelector('.cxr-ui-reasoning-slider')
      const input = dom.window.document.querySelector<HTMLInputElement>('input[type="range"]')!
      expect(sliderWrap).not.toBeNull()
      expect(sliderWrap?.hasAttribute('data-hot')).toBe(false)
      expect(sliderWrap?.hasAttribute('data-particles')).toBe(false)
      expect(input.getAttribute('aria-label')).toBe('Reasoning effort')
      expect(input.getAttribute('aria-valuetext')).toBe('Provider default')
      expect(input.value).toBe('0')
      expect(input.max).toBe('3')
      expect(dom.window.document.querySelectorAll('.cxmp-reasoning-marks > span')).toHaveLength(4)

      await act(async () => {
        input.value = '3'
        input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
        input.dispatchEvent(new dom.window.KeyboardEvent('keyup', { key: 'End', bubbles: true }))
      })
      expect(onChange).toHaveBeenCalledTimes(1)
      expect(onChange).toHaveBeenCalledWith('high')

      await act(async () =>
        root.render(
          React.createElement(ReasoningSlider, {
            'aria-label': 'Reasoning effort',
            options,
            value: 'high',
            fast: true,
            onChange,
          }),
        )
      )
      expect(sliderWrap?.getAttribute('data-hot')).toBe('true')
      expect(sliderWrap?.getAttribute('data-peak')).toBe('true')
      expect(input.getAttribute('aria-valuetext')).toBe('High')

      await act(async () =>
        root.render(
          React.createElement(ReasoningSlider, {
            'aria-label': 'Reasoning effort',
            options,
            value: 'high',
            disabled: true,
            onChange,
          }),
        )
      )
      expect(input.disabled).toBe(true)
      expect(sliderWrap?.getAttribute('data-disabled')).toBe('true')
    } finally {
      await act(async () => root.unmount())
      runtime.dispose()
      dom.window.close()
    }
  })
})
