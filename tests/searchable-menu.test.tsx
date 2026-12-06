import React, { act, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cordisXSharedModuleSource } from '../packages/cli/src/launcher/react-virtual-modules.js'
import {
  filterSearchableMenuItems,
  MenuChoiceRow,
  PublicSearchableMenu,
} from '../packages/cli/src/renderer/host-ui/SearchableMenu.js'
import { installSharedReactRuntime, SHARED_REACT_STYLES } from '../packages/cli/src/renderer/react-runtime.js'
import type { SearchableMenuItem } from '../packages/cli/src/ui.js'
import { reactManagerFixture } from './helpers/react-manager.js'

const ITEMS: readonly SearchableMenuItem[] = [
  { id: 'openai', label: 'Codex Official', searchText: ['codex', 'openai'], selected: true },
  { id: 'deepseek', label: 'DeepSeek', searchText: ['dsh', 'deepseek'] },
  { id: 'openrouter', label: 'OpenRouter', searchText: ['openrouter', 'router'] },
  { id: 'fm-doubao', label: 'Doubao Relay', searchText: ['fm-doubao', 'ark'] },
]

function Harness({ onSelect }: { readonly onSelect: (id: string) => void }) {
  const [open, setOpen] = useState(false)
  const [selectedId, setSelectedId] = useState('openai')
  return (
    <PublicSearchableMenu
      open={open}
      onOpenChange={setOpen}
      aria-label="Model services"
      searchable="always"
      searchPlaceholder="Search model services"
      clearSearchLabel="Clear search"
      noMatchesLabel="No matching model services"
      items={ITEMS.map(item => ({
        ...item,
        selected: item.id === selectedId,
        leading: <span data-leading-id={item.id} />,
      }))}
      onSelect={id => {
        setSelectedId(id)
        onSelect(id)
      }}
      trigger={
        <button type="button" data-test-trigger="true" onClick={() => setOpen(current => !current)}>
          {selectedId}
        </button>
      }
    />
  )
}

let disposeFixture: (() => Promise<void>) | undefined

afterEach(async () => {
  await disposeFixture?.()
  disposeFixture = undefined
})

describe('PublicSearchableMenu and shared cordisx/ui registration', () => {
  it('filters by label, id, and searchText while strictly preserving input order', () => {
    const ordered = [
      { id: 'z-last', label: 'Zulu Alpha', searchText: ['service-z'] },
      { id: 'a-first', label: 'Alpha One', searchText: ['service-a'] },
      { id: 'm-mid', label: 'Mid Alpha', searchText: ['service-m'] },
    ]
    expect(filterSearchableMenuItems(ordered, 'alpha').map(item => item.id)).toEqual([
      'z-last',
      'a-first',
      'm-mid',
    ])
    expect(filterSearchableMenuItems(ordered, 'service-a').map(item => item.id)).toEqual(['a-first'])
    expect(filterSearchableMenuItems(ordered, 'm-mid').map(item => item.id)).toEqual(['m-mid'])
    expect(filterSearchableMenuItems(ordered, 'missing')).toEqual([])
  })

  it('supports leading slots, checkmarks, bottom search, clear, keyboard nav, and Escape', async () => {
    const fixture = reactManagerFixture()
    disposeFixture = fixture.dispose
    const onSelect = vi.fn()
    await fixture.render(<Harness onSelect={onSelect} />)

    await fixture.click('[data-test-trigger="true"]')

    const body = fixture.element('.cxr-ui-searchable-menu__body')
    const searchRow = fixture.element('.cxr-ui-searchable-menu__search')
    expect(body.lastElementChild).toBe(searchRow)

    const initialChoices = [...fixture.document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    expect(initialChoices.map(button => button.dataset.optionId)).toEqual([
      'openai',
      'deepseek',
      'openrouter',
      'fm-doubao',
    ])
    expect(initialChoices[0]?.getAttribute('aria-checked')).toBe('true')
    expect(initialChoices[0]?.querySelector('[data-host-icon-key="control.check"]')).not.toBeNull()
    expect(initialChoices[1]?.querySelector('[data-host-icon-key="control.check"]')).toBeNull()
    expect(initialChoices[1]?.querySelector('[data-leading-id="deepseek"]')).not.toBeNull()

    const searchInput = fixture.element('input[type="search"]') as HTMLInputElement
    await fixture.type('input[type="search"]', 'fm-doubao')
    expect(
      [...fixture.document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].map(b => b.dataset.optionId),
    ).toEqual(['fm-doubao'])

    // Clear resets filter and returns focus to search input.
    await fixture.click('[aria-label="Clear search"]')
    expect(fixture.document.querySelectorAll('[role="menuitemradio"]')).toHaveLength(4)
    expect(fixture.document.activeElement).toBe(searchInput)

    // No matches renders honest status while keeping search mounted.
    await fixture.type('input[type="search"]', 'nonexistent-provider')
    expect(fixture.element('[role="status"]').textContent).toContain('No matching model services')
    await fixture.click('[aria-label="Clear search"]')

    // ArrowDown from search focuses first item; ArrowDown again moves to second; Enter selects and closes.
    await act(async () => {
      searchInput.dispatchEvent(
        new fixture.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      )
    })
    const firstChoice = fixture.document.querySelector<HTMLButtonElement>('[data-option-id="openai"]')!
    expect(fixture.document.activeElement).toBe(firstChoice)
    await act(async () => {
      firstChoice.dispatchEvent(
        new fixture.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      )
    })
    const secondChoice = fixture.document.querySelector<HTMLButtonElement>('[data-option-id="deepseek"]')!
    expect(fixture.document.activeElement).toBe(secondChoice)
    await act(async () => {
      secondChoice.click()
      await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 0))
    })
    expect(onSelect).toHaveBeenCalledWith('deepseek')
    expect(fixture.document.querySelector('.cxr-ui-searchable-menu')).toBeNull()

    // Reopen and press Escape -> closes and restores focus to trigger.
    await fixture.click('[data-test-trigger="true"]')
    expect(fixture.document.querySelector('.cxr-ui-searchable-menu')).not.toBeNull()
    await act(async () => {
      fixture.document.dispatchEvent(
        new fixture.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
      await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 0))
    })
    expect(fixture.document.querySelector('.cxr-ui-searchable-menu')).toBeNull()
    expect(fixture.document.activeElement).toBe(fixture.element('[data-test-trigger="true"]'))
  })

  it('registers SearchableMenu, MenuChoiceRow, and public host action icons in shared runtime', async () => {
    const fixture = reactManagerFixture()
    const runtime = installSharedReactRuntime(fixture.document)
    disposeFixture = async () => {
      runtime.dispose()
      await fixture.dispose()
    }
    expect(typeof runtime.ui.SearchableMenu).toBe('function')
    expect(SHARED_REACT_STYLES).toContain('.cxr-ui-searchable-menu')
    expect(cordisXSharedModuleSource('cordisx/ui')).toContain(
      'export const SearchableMenu = runtime.ui.SearchableMenu;',
    )

    const tokens = [
      'host:copy',
      'host:edit',
      'host:delete',
      'host:more',
      'host:close',
      'host:chat',
      'host:turns-control',
    ] as const
    const onSelect = vi.fn()
    await fixture.render(
      <div>
        <MenuChoiceRow
          className="cxmp-choice"
          data-provider-id="deepseek"
          selected={true}
          onSelect={onSelect}
          leading={<span data-shared-leading="true" />}
          content={<span>DeepSeek</span>}
        />
        {tokens.map(token => (
          <span key={token} data-token={token}>
            <runtime.ui.Icon name={token} />
          </span>
        ))}
      </div>,
    )
    const row = fixture.element('button.cxmp-choice[data-provider-id="deepseek"]')
    expect(row.getAttribute('role')).toBe('menuitemradio')
    expect(row.getAttribute('aria-checked')).toBe('true')
    expect(row.querySelector('[data-host-icon-key="control.check"]')).not.toBeNull()
    await fixture.click('button.cxmp-choice[data-provider-id="deepseek"]')
    expect(onSelect).toHaveBeenCalledTimes(1)

    for (const token of tokens) {
      const iconHost = fixture.element(`[data-token="${token}"]`)
      const svg = iconHost.querySelector('svg')
      expect(svg, `missing svg for ${token}`).not.toBeNull()
      expect(svg!.innerHTML.trim().length, `empty svg for ${token}`).toBeGreaterThan(0)
    }
  })
})
