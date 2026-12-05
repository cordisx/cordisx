import React, { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it } from 'vitest'
import { Popover } from '../packages/cli/src/renderer/host-ui/Popover.js'
import { cordisXSharedModuleSource } from '../packages/cli/src/launcher/react-virtual-modules.js'

const previous = {
  window: globalThis.window,
  document: globalThis.document,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}
afterEach(() => Object.assign(globalThis, previous))

it('exports the shared popover and closes an initially open portal with focus restored', async () => {
  expect(cordisXSharedModuleSource('cordisx/ui')).toContain('export const Popover = runtime.ui.Popover;')
  const dom = new JSDOM(
    '<!doctype html><html><head><style>.consumer-menu{position:absolute;bottom:100%;right:0}</style></head><body><div class="cxr-root"><div id="root"></div></div><button id="outside">Outside</button></body></html>',
    {
      url: 'https://host.invalid/',
    },
  )
  Object.defineProperty(dom.window, 'matchMedia', {
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  function Example() {
    const [open, setOpen] = useState(true)
    return (
      <Popover
        open={open}
        onOpenChange={setOpen}
        trigger={<button>Open</button>}
        content={<button>Choice</button>}
        className="consumer-menu"
        role="menu"
        aria-label="Options"
      />
    )
  }
  try {
    await act(async () => root.render(<Example />))
    const panel = dom.window.document.querySelector<HTMLElement>('[role="menu"][aria-label="Options"]')!
    expect(panel).not.toBeNull()
    expect(panel.textContent).toBe('Choice')
    expect(panel.parentElement).toBe(dom.window.document.querySelector('.cxr-root'))
    expect(panel.style.visibility).toBe('visible')
    expect(dom.window.getComputedStyle(panel).position).toBe('fixed')
    expect(dom.window.getComputedStyle(panel).bottom).toBe('auto')
    expect(dom.window.getComputedStyle(panel).right).toBe('auto')
    await act(async () => panel.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true })))
    expect(dom.window.document.querySelector('[role="menu"]')).not.toBeNull()
    await act(async () =>
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    )
    expect(dom.window.document.querySelector('[role="menu"]')).toBeNull()
    expect(dom.window.document.activeElement?.textContent).toBe('Open')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
