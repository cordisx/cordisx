import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../packages/cli/src/renderer/react-runtime.js'
import type { SearchFieldProps } from '../packages/cli/src/ui.js'

const previous = {
  document: globalThis.document,
  window: globalThis.window,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}
let dom: JSDOM
let runtime: SharedReactRuntime
let root: ReturnType<typeof createRoot>

afterEach(async () => {
  if (root !== undefined) await act(async () => root.unmount())
  runtime?.dispose()
  dom?.window.close()
  Object.assign(globalThis, previous)
})

async function render(props: Partial<SearchFieldProps> = {}) {
  dom = new JSDOM('<!doctype html><html data-theme="light"><head></head><body><div id="root"></div></body></html>', {
    url: 'https://host.invalid/',
  })
  // React was imported before this Node fixture had a document, so its legacy
  // input feature detection requires the same no-op hooks as other DOM suites.
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    attachEvent: { configurable: true, value() {} },
    detachEvent: { configurable: true, value() {} },
  })
  Object.assign(globalThis, {
    document: dom.window.document,
    window: dom.window,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  runtime = installSharedReactRuntime(dom.window.document)
  root = createRoot(dom.window.document.getElementById('root')!)
  const onChange = vi.fn()
  const SearchField = runtime.ui.SearchField
  await act(async () =>
    root.render(<SearchField aria-label="Search rooms" value="chess" onChange={onChange} {...props} />)
  )
  return {
    onChange,
    input: dom.window.document.querySelector('input')!,
    row: dom.window.document.querySelector<HTMLElement>('.cxr-ui-filter-search')!,
    button: dom.window.document.querySelector('button'),
    SearchField,
  }
}

describe('public SearchField clear action', () => {
  it('preserves native search behavior by default and focuses from the icon or row', async () => {
    const { input, row, button, onChange } = await render()
    expect(input.type).toBe('search')
    expect(input.getAttribute('aria-label')).toBe('Search rooms')
    expect(button).toBeNull()
    expect(row.hasAttribute('data-clearable')).toBe(false)
    row.click()
    expect(dom.window.document.activeElement).toBe(input)
    input.blur()
    row.querySelector<HTMLElement>('[data-host-icon-key="search"]')!.click()
    expect(dom.window.document.activeElement).toBe(input)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('clears once through the controlled callback and focuses the existing input', async () => {
    const { input, row, button, onChange } = await render({ clearable: true, clearLabel: '清空搜索' })
    expect(row.tagName).toBe('SPAN')
    expect(button!.type).toBe('button')
    expect(button!.getAttribute('aria-label')).toBe('清空搜索')
    expect(button!.getAttribute('title')).toBe('清空搜索')
    expect(button!.querySelector('[data-host-icon-key="close"] svg')?.getAttribute('data-host-icon-provider'))
      .toBe('builtin:reicon')
    expect(button!.classList.contains('cxh-search-clear')).toBe(true)
    await act(async () => button!.click())
    expect(onChange.mock.calls).toEqual([['']])
    expect(dom.window.document.activeElement).toBe(input)
    expect(input.value).toBe('chess')
    expect(input.hasAttribute('clearable')).toBe(false)
    expect(input.hasAttribute('clearLabel')).toBe(false)
  })

  it('hides the action when the owner updates the value to empty and defaults the label', async () => {
    const { button, SearchField } = await render({ clearable: true })
    expect(button!.getAttribute('aria-label')).toBe('Clear search')
    await act(async () => root.render(<SearchField value="" onChange={() => {}} clearable />))
    expect(dom.window.document.querySelector('button')).toBeNull()
    expect(dom.window.document.querySelector('input')!.value).toBe('')
  })

  it.each([{ disabled: true }, { readOnly: true }])('does not mutate a protected field: %j', async props => {
    const { button, onChange } = await render({ clearable: true, ...props })
    expect(button!.disabled).toBe(true)
    await act(async () => button!.click())
    expect(onChange).not.toHaveBeenCalled()
  })

  it('publishes scoped native cancel suppression and keeps standard button hover/focus rules', async () => {
    await render({ clearable: true, clearLabel: '   ' })
    expect(dom.window.document.querySelector('button')!.getAttribute('aria-label')).toBe('Clear search')
    const css = dom.window.document.querySelector<HTMLStyleElement>('style[data-cordisx-shared-react]')!.textContent!
    expect(css).toContain('.cxh-search-field[data-clearable="true"] input::-webkit-search-cancel-button')
    expect(css).toContain('.cxh-search-clear:focus-visible')
    expect(css).toContain('.cxh-search-clear:hover:not(:disabled)')
    expect(css).toContain('.cxh-search-field:focus-within')
    expect(css).not.toContain('#2f7cff')
    expect(css.toLowerCase()).not.toContain('#0052d9')
    expect(css).toContain('.cxh-sidebar-search-bar[data-open="true"]')
    expect(css).toContain('.cxh-nav-tree-group-toggle')
  })

  it('supports variant (ghost/filled/outlined/bar) and size (default/compact) without leaking DOM attrs', async () => {
    const { input, row, SearchField } = await render({ variant: 'filled', size: 'compact', clearable: true })
    expect(row.getAttribute('data-variant')).toBe('filled')
    expect(row.getAttribute('data-size')).toBe('compact')
    expect(input.hasAttribute('variant')).toBe(false)
    expect(input.hasAttribute('size')).toBe(false)

    await act(async () =>
      root.render(<SearchField aria-label="Search rooms" value="x" onChange={() => {}} variant="outlined" />)
    )
    expect(row.getAttribute('data-variant')).toBe('outlined')
    expect(row.getAttribute('data-size')).toBe('default')

    await act(async () =>
      root.render(<SearchField aria-label="Search rooms" value="x" onChange={() => {}} variant="bar" />)
    )
    expect(row.getAttribute('data-variant')).toBe('bar')
  })

  it('exposes universal SidebarSearchBar and NavTree primitives on cordisx/ui runtime', async () => {
    await render()
    const { SidebarSearchBar, NavTree, NavTreeGroup, NavTreeItem } = runtime.ui
    const onOpenChange = vi.fn()
    const onChange = vi.fn()
    const onToggle = vi.fn()
    const onSelect = vi.fn()
    const triggerRef = React.createRef<HTMLButtonElement>()

    await act(async () => {
      root.render(
        <div>
          <button ref={triggerRef} type="button">Toggle</button>
          <SidebarSearchBar
            open={false}
            onOpenChange={onOpenChange}
            value="abc"
            onChange={onChange}
            placeholder="Filter…"
            restoreFocusRef={triggerRef}
          />
          <NavTree>
            <NavTreeGroup id="grp" label="Models" expanded={false} onExpandedChange={onToggle}>
              <NavTreeItem label="Model services" onSelect={onSelect} />
            </NavTreeGroup>
          </NavTree>
        </div>,
      )
    })

    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.cxh-sidebar-search-bar')).not.toBeNull()
      expect(dom.window.document.querySelector('[data-nav-tree-toggle="grp"]')).not.toBeNull()
    })
    const bar = dom.window.document.querySelector<HTMLElement>('.cxh-sidebar-search-bar')!
    const input = bar.querySelector<HTMLInputElement>('input')!
    expect(bar.getAttribute('data-open')).toBe('false')
    expect(bar.getAttribute('aria-hidden')).toBe('true')
    expect(input.tabIndex).toBe(-1)

    const groupToggle = dom.window.document.querySelector<HTMLButtonElement>('[data-nav-tree-toggle="grp"]')!
    const treeItem = dom.window.document.querySelector<HTMLButtonElement>('.cxh-nav-tree-item')!
    expect(groupToggle.getAttribute('aria-expanded')).toBe('false')
    expect(treeItem.tabIndex).toBe(-1)
    expect(treeItem.getAttribute('data-tree-collapsed')).toBe('true')
    await act(async () => {
      groupToggle.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(onToggle).toHaveBeenCalledWith(true)

    // Open bar -> first Escape clears text, second Escape closes bar and restores focus to trigger
    await act(async () => {
      root.render(
        <div>
          <button ref={triggerRef} type="button">Toggle</button>
          <SidebarSearchBar
            open={true}
            onOpenChange={onOpenChange}
            value="abc"
            onChange={onChange}
            placeholder="Filter…"
            restoreFocusRef={triggerRef}
          />
        </div>,
      )
    })
    const openInput = dom.window.document.querySelector<HTMLInputElement>('.cxh-sidebar-search-bar input')!
    openInput.focus()
    await act(async () => {
      openInput.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(onChange).toHaveBeenCalledWith('')
    expect(onOpenChange).not.toHaveBeenCalled()

    await act(async () => {
      root.render(
        <div>
          <button ref={triggerRef} type="button">Toggle</button>
          <SidebarSearchBar
            open={true}
            onOpenChange={onOpenChange}
            value=""
            onChange={onChange}
            placeholder="Filter…"
            restoreFocusRef={triggerRef}
          />
        </div>,
      )
    })
    const emptyInput = dom.window.document.querySelector<HTMLInputElement>('.cxh-sidebar-search-bar input')!
    emptyInput.focus()
    await act(async () => {
      emptyInput.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
