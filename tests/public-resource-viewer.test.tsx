import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isSafeResourceImageUrl,
  ResourceViewer,
  ResourceViewerProvider,
  useResourceViewer,
} from '../packages/cli/src/renderer/host-ui/ResourceViewer.js'
import type { ResourceViewerCloseReason, ResourceViewerItem } from '../packages/cli/src/ui-resource-viewer.js'

const previous = {
  document: globalThis.document,
  window: globalThis.window,
  MutationObserver: globalThis.MutationObserver,
  HTMLElement: globalThis.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => Object.assign(globalThis, previous))

function installDom(lang = 'en'): JSDOM {
  const dom = new JSDOM(
    `<!doctype html><html lang="${lang}"><head></head><body><div id="app"><button id="opener" type="button">Open</button><div id="root"></div></div></body></html>`,
    { url: 'https://host.invalid/' },
  )
  Object.assign(globalThis, {
    document: dom.window.document,
    window: dom.window,
    MutationObserver: dom.window.MutationObserver,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

const PNG_DATA =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

const SAMPLE_ITEMS: readonly ResourceViewerItem[] = [
  { kind: 'image', id: 'img-1', src: PNG_DATA, alt: 'First photo', title: 'First photo' },
  { kind: 'image', id: 'img-2', src: 'blob:https://host.invalid/abc-123', alt: 'Second photo', title: 'Second photo' },
]

describe('public ResourceViewer', () => {
  it('validates resource image URLs fail-closed', () => {
    expect(isSafeResourceImageUrl('blob:https://host.invalid/1')).toBe(true)
    expect(isSafeResourceImageUrl(PNG_DATA)).toBe(true)
    expect(isSafeResourceImageUrl('/api/renderer/attachments/preview')).toBe(true)
    expect(isSafeResourceImageUrl('https://example.com/a.png')).toBe(true)

    expect(isSafeResourceImageUrl(undefined)).toBe(false)
    expect(isSafeResourceImageUrl('')).toBe(false)
    expect(isSafeResourceImageUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeResourceImageUrl('vbscript:msgbox(1)')).toBe(false)
    expect(isSafeResourceImageUrl('file:///etc/passwd')).toBe(false)
    expect(isSafeResourceImageUrl('data:image/svg+xml;base64,PHN2Zy8+')).toBe(false)
    expect(isSafeResourceImageUrl('data:text/html;base64,PGI+')).toBe(false)
    expect(isSafeResourceImageUrl('//evil.example/a.png')).toBe(false)
    expect(isSafeResourceImageUrl('https://example.com/a.png\n')).toBe(true)
    expect(isSafeResourceImageUrl('https://example.com/a\u0000.png')).toBe(false)
  })

  it('portals into document.body, locks/restores scroll, navigates multi-image items, zooms, and restores focus', async () => {
    const dom = installDom()
    const opener = dom.window.document.querySelector<HTMLButtonElement>('#opener')!
    opener.focus()
    dom.window.document.body.style.overflow = 'auto'
    const host = dom.window.document.querySelector<HTMLElement>('#root')!
    const root = createRoot(host)
    const onClose = vi.fn<(reason: ResourceViewerCloseReason) => void>()

    await act(async () => {
      root.render(
        <ResourceViewer open items={SAMPLE_ITEMS} onClose={onClose} />,
      )
    })

    const dialog = dom.window.document.body.querySelector<HTMLElement>('.cxr-ui-rv')
    expect(dialog).not.toBeNull()
    expect(dialog?.parentElement).toBe(dom.window.document.body)
    expect(host.querySelector('.cxr-ui-rv')).toBeNull()
    expect(dialog?.getAttribute('role')).toBe('dialog')
    expect(dialog?.getAttribute('aria-modal')).toBe('true')
    expect(dom.window.document.body.style.overflow).toBe('hidden')
    expect(dialog?.querySelector('.cxr-ui-rv__counter')?.textContent).toBe('1 / 2')

    // ArrowRight moves to second item
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(dialog?.querySelector('.cxr-ui-rv__counter')?.textContent).toBe('2 / 2')
    expect(dialog?.querySelector('.cxr-ui-rv__title')?.textContent).toBe('Second photo')

    // Thumbnail click moves back to first item
    const thumbs = dialog?.querySelectorAll<HTMLButtonElement>('.cxr-ui-rv__thumb')
    expect(thumbs?.length).toBe(2)
    await act(async () => {
      thumbs?.[0]?.click()
    })
    expect(dialog?.querySelector('.cxr-ui-rv__counter')?.textContent).toBe('1 / 2')

    // Zoom in / zoom out / reset via buttons and keyboard
    const zoomInBtn = dialog?.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')
    const zoomOutBtn = dialog?.querySelector<HTMLButtonElement>('button[aria-label="Zoom out"]')
    expect(Number(dialog?.getAttribute('data-scale'))).toBeCloseTo(1, 2)
    await act(async () => {
      zoomInBtn?.click()
    })
    expect(Number(dialog?.getAttribute('data-scale'))).toBeCloseTo(1.25, 2)
    await act(async () => {
      zoomOutBtn?.click()
    })
    expect(Number(dialog?.getAttribute('data-scale'))).toBeCloseTo(1, 2)
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '+', bubbles: true }))
    })
    expect(Number(dialog?.getAttribute('data-scale'))).toBeGreaterThan(1.2)
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '0', bubbles: true }))
    })
    expect(Number(dialog?.getAttribute('data-scale'))).toBeCloseTo(1, 2)

    // Double-click toggles zoom
    const canvas = dialog?.querySelector<HTMLElement>('.cxr-ui-rv__canvas')
    await act(async () => {
      canvas?.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    expect(Number(dialog?.getAttribute('data-scale'))).toBeCloseTo(2, 2)
    await act(async () => {
      canvas?.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    expect(Number(dialog?.getAttribute('data-scale'))).toBeCloseTo(1, 2)

    // Backdrop click triggers onClose('backdrop')
    const stage = dialog?.querySelector<HTMLElement>('.cxr-ui-rv__stage')!
    await act(async () => {
      stage.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledWith('backdrop')

    // Escape triggers onClose('escape')
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledWith('escape')

    // Unmount restores scroll & focus
    await act(async () => {
      root.unmount()
    })
    expect(dom.window.document.body.style.overflow).toBe('auto')
    await new Promise(resolve => queueMicrotask(() => resolve(undefined)))
    expect(dom.window.document.activeElement).toBe(opener)
    dom.window.close()
  })

  it('rejects unsafe image URLs and supports custom items with actions', async () => {
    const dom = installDom()
    const host = dom.window.document.querySelector<HTMLElement>('#root')!
    const root = createRoot(host)
    const onCustomAction = vi.fn()

    await act(async () => {
      root.render(
        <ResourceViewer
          open
          items={[
            { kind: 'image', id: 'bad', src: 'javascript:alert(1)', alt: 'Bad' },
            {
              kind: 'custom',
              id: 'card',
              title: 'Payment Card',
              render: () => <div data-testid="custom-content">Hello Card</div>,
              actions: [{ id: 'act', label: 'Inspect', onClick: onCustomAction }],
            },
          ]}
          onClose={() => {}}
        />,
      )
    })

    const dialog = dom.window.document.body.querySelector<HTMLElement>('.cxr-ui-rv')!
    expect(dialog.querySelector('img.cxr-ui-rv__image')).toBeNull()
    expect(dialog.querySelector('.cxr-ui-rv__error')?.textContent).toBe('Unable to display this image')

    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(dialog.querySelector('[data-testid="custom-content"]')?.textContent).toBe('Hello Card')
    const actionBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Inspect"]')!
    await act(async () => {
      actionBtn.click()
    })
    expect(onCustomAction).toHaveBeenCalledTimes(1)

    await act(async () => {
      root.unmount()
    })
    dom.window.close()
  })

  it('supports imperative open, setActiveIndex, and close via ResourceViewerProvider/useResourceViewer', async () => {
    const dom = installDom('zh-CN')
    const host = dom.window.document.querySelector<HTMLElement>('#root')!
    const root = createRoot(host)
    const onClose = vi.fn()

    function Trigger() {
      const viewer = useResourceViewer()
      return (
        <div>
          <button
            id="open-btn"
            type="button"
            onClick={() => viewer.open({ items: SAMPLE_ITEMS, initialIndex: 0, onClose })}
          >
            Open
          </button>
          <button id="jump-btn" type="button" onClick={() => viewer.setActiveIndex(1)}>Jump</button>
          <button id="close-btn" type="button" onClick={() => viewer.close()}>Close</button>
        </div>
      )
    }

    await act(async () => {
      root.render(
        <ResourceViewerProvider>
          <Trigger />
        </ResourceViewerProvider>,
      )
    })

    expect(dom.window.document.body.querySelector('.cxr-ui-rv')).toBeNull()

    await act(async () => {
      dom.window.document.querySelector<HTMLButtonElement>('#open-btn')!.click()
    })
    expect(dom.window.document.body.querySelector('.cxr-ui-rv__counter')?.textContent).toBe('1 / 2')

    await act(async () => {
      dom.window.document.querySelector<HTMLButtonElement>('#jump-btn')!.click()
    })
    expect(dom.window.document.body.querySelector('.cxr-ui-rv__counter')?.textContent).toBe('2 / 2')

    await act(async () => {
      dom.window.document.querySelector<HTMLButtonElement>('#close-btn')!.click()
    })
    expect(dom.window.document.body.querySelector('.cxr-ui-rv')).toBeNull()
    expect(onClose).toHaveBeenCalledWith('programmatic')

    await act(async () => {
      root.unmount()
    })
    dom.window.close()
  })

  it('tracks PWA window-controls-overlay visibility via data-pwa-wco', async () => {
    const dom = installDom()
    const listeners = new Set<() => void>()
    const wco = {
      visible: true,
      addEventListener: (_type: string, listener: () => void) => {
        listeners.add(listener)
      },
      removeEventListener: (_type: string, listener: () => void) => {
        listeners.delete(listener)
      },
    }
    Object.defineProperty(dom.window.navigator, 'windowControlsOverlay', {
      configurable: true,
      value: wco,
    })
    const host = dom.window.document.querySelector<HTMLElement>('#root')!
    const root = createRoot(host)

    await act(async () => {
      root.render(<ResourceViewer open items={SAMPLE_ITEMS} onClose={() => {}} />)
    })

    const dialog = dom.window.document.body.querySelector<HTMLElement>('.cxr-ui-rv')!
    expect(dialog.getAttribute('data-pwa-wco')).toBe('true')

    wco.visible = false
    await act(async () => {
      for (const listener of listeners) listener()
    })
    expect(dialog.getAttribute('data-pwa-wco')).toBeNull()

    await act(async () => {
      root.unmount()
    })
    dom.window.close()
  })
})
