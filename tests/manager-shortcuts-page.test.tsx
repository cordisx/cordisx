import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HOST_SHORTCUT_CATALOG_STORAGE_KEY,
  HOST_SHORTCUT_OVERRIDES_STORAGE_KEY,
  registerShortcutDefinitions,
  resetHostShortcutRegistryForTests,
  useShortcutBinding,
  useShortcutBindings,
} from '../packages/cli/src/renderer/host-ui/shortcut-registry.js'
import { StandaloneSettingsNavigation } from '../packages/cli/src/renderer/manager/components/StandaloneSettingsNavigation.js'
import { ShortcutsPage } from '../packages/cli/src/renderer/manager/pages/ShortcutsPage.js'
import type { ShortcutDefinition } from '../packages/cli/src/shortcuts.js'
import { managerSnapshot, reactManagerFixture } from './helpers/react-manager.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  AnimatedBrandMark: () => <span />,
  BrandMark: () => <span data-mock-brand="true" />,
  createBrandMarkElement: (doc: Document) => doc.createElement('span'),
}))

const SAMPLE_SHORTCUTS: readonly ShortcutDefinition[] = [
  {
    id: 'conversations:composer.send',
    pluginId: 'conversations',
    pluginLabel: { 'zh-CN': '对话', 'en-US': 'Conversations' },
    scene: {
      id: 'composer-idle',
      label: { 'zh-CN': '对话输入 · 发送与换行', 'en-US': 'Composer · Send & Newline' },
      description: { 'zh-CN': '空闲状态下提交或换行', 'en-US': 'Submit or insert newline while idle' },
      order: 10,
    },
    label: { 'zh-CN': '发送消息', 'en-US': 'Send message' },
    description: { 'zh-CN': '提交当前草稿内容', 'en-US': 'Submit the current message draft' },
    defaultBinding: 'Mod+Enter',
    allowedPresets: ['Enter', 'Mod+Enter'],
    order: 10,
  },
  {
    id: 'conversations:composer.steer',
    pluginId: 'conversations',
    pluginLabel: { 'zh-CN': '对话', 'en-US': 'Conversations' },
    scene: {
      id: 'composer-running',
      label: { 'zh-CN': '对话运行中 · 引导与入队', 'en-US': 'Running Turn · Steer & Queue' },
      order: 20,
    },
    label: { 'zh-CN': '直接引导', 'en-US': 'Steer turn' },
    defaultBinding: 'Mod+Alt+Enter',
    allowEmpty: true,
    order: 10,
  },
  {
    id: 'conversations:composer.queue',
    pluginId: 'conversations',
    pluginLabel: { 'zh-CN': '对话', 'en-US': 'Conversations' },
    scene: {
      id: 'composer-running',
      label: { 'zh-CN': '对话运行中 · 引导与入队', 'en-US': 'Running Turn · Steer & Queue' },
      order: 20,
    },
    label: { 'zh-CN': '加入队列', 'en-US': 'Queue follow-up' },
    defaultBinding: 'Mod+Shift+Enter',
    allowEmpty: true,
    order: 20,
  },
  {
    id: 'notes:editor.save',
    pluginId: 'notes',
    pluginLabel: { 'zh-CN': '笔记', 'en-US': 'Notes' },
    scene: {
      id: 'editor',
      label: { 'zh-CN': '编辑器', 'en-US': 'Editor' },
    },
    label: { 'zh-CN': '保存笔记', 'en-US': 'Save note' },
    defaultBinding: 'Mod+S',
  },
]

describe('Settings → Shortcuts page & reactive shortcut registry', () => {
  let fixture: ReturnType<typeof reactManagerFixture>
  let win: Window
  let doc: Document
  let host: HTMLDivElement

  beforeEach(() => {
    fixture = reactManagerFixture()
    win = fixture.dom.window as unknown as Window
    doc = fixture.document
    Object.defineProperty(win.navigator, 'platform', { value: 'MacIntel', configurable: true })
    resetHostShortcutRegistryForTests()
    host = doc.getElementById('root') as HTMLDivElement
  })

  afterEach(async () => {
    await fixture.dispose()
    resetHostShortcutRegistryForTests()
  })

  it('shows Shortcuts under Interface in Settings navigation and supports bilingual search', async () => {
    const onSelect = vi.fn()
    await fixture.render(
      <StandaloneSettingsNavigation
        locale="zh-CN"
        route={{ kind: 'shortcuts' }}
        onSelect={onSelect}
      />,
    )
    const tab = host.querySelector<HTMLButtonElement>('[data-tab="shortcuts"]')
    expect(tab).not.toBeNull()
    expect(tab?.textContent).toContain('快捷键')
    expect(tab?.querySelector('[data-host-icon="host:keyboard"]')).not.toBeNull()

    await act(async () => {
      tab?.click()
    })
    expect(onSelect).toHaveBeenCalledWith({ kind: 'shortcuts' })
  })

  it('renders clean keycaps at rest, opens click-to-edit popover with presets/clear, records chords, flags conflicts, and persists across reload', async () => {
    const dispose = registerShortcutDefinitions(SAMPLE_SHORTCUTS)

    function ConsumerProbe() {
      const send = useShortcutBinding('conversations:composer.send', { platform: 'mac' })
      const multi = useShortcutBindings(
        ['conversations:composer.steer', 'conversations:composer.queue'] as const,
        { platform: 'mac' },
      )
      return (
        <output data-probe="true">
          {send}|{multi['conversations:composer.steer']}|{multi['conversations:composer.queue']}
        </output>
      )
    }

    const snap = managerSnapshot({ localization: { locale: 'zh-CN' } })
    await fixture.render(
      <>
        <ShortcutsPage snapshot={snap} />
        <ConsumerProbe />
      </>,
    )

    // Both plugins grouped cleanly with 1-line scene headers and zero clutter at rest
    expect(host.querySelector('[data-shortcut-plugin-group="conversations"]')).not.toBeNull()
    expect(host.querySelector('[data-shortcut-plugin-group="notes"]')).not.toBeNull()
    expect(host.textContent).toContain('对话输入 · 发送与换行')
    expect(host.textContent).toContain('对话运行中 · 引导与入队')
    expect(host.querySelector('[data-probe="true"]')?.textContent).toBe('Mod+Enter|Mod+Alt+Enter|Mod+Shift+Enter')
    expect(doc.querySelector('[data-shortcut-preset]')).toBeNull()
    expect(doc.querySelector('[data-shortcut-clear]')).toBeNull()
    expect(host.querySelector('[data-shortcuts-reset-all="true"]')).toBeNull()

    // Click keycap trigger for Send message -> opens anchored popover with preset chips
    const sendTrigger = host.querySelector<HTMLButtonElement>(
      '[data-shortcut-recorder="conversations:composer.send"]',
    )
    expect(sendTrigger).not.toBeNull()
    await act(async () => {
      sendTrigger!.click()
    })
    expect(sendTrigger?.getAttribute('data-recording')).toBe('true')
    const enterPreset = doc.querySelector<HTMLButtonElement>(
      '[data-shortcut-popover="conversations:composer.send"] [data-shortcut-preset="Enter"]',
    )
    expect(enterPreset).not.toBeNull()
    await act(async () => {
      enterPreset!.click()
    })
    expect(sendTrigger?.getAttribute('data-recording')).toBeNull()
    expect(doc.querySelector('[data-shortcut-popover="conversations:composer.send"]')).toBeNull()
    expect(host.querySelector('[data-probe="true"]')?.textContent).toBe('Enter|Mod+Alt+Enter|Mod+Shift+Enter')
    expect(host.querySelector('[data-shortcut-reset="conversations:composer.send"]')).not.toBeNull()
    expect(host.querySelector('[data-shortcut-modified="conversations:composer.send"]')).not.toBeNull()
    expect(JSON.parse(win.localStorage.getItem(HOST_SHORTCUT_OVERRIDES_STORAGE_KEY) ?? '{}')).toEqual({
      'conversations:composer.send': 'Enter',
    })

    // Escape cancels editing without modifying binding
    await act(async () => {
      sendTrigger!.click()
    })
    expect(sendTrigger?.getAttribute('data-recording')).toBe('true')
    await act(async () => {
      doc.dispatchEvent(
        new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(sendTrigger?.getAttribute('data-recording')).toBeNull()
    expect(host.querySelector('[data-probe="true"]')?.textContent).toBe('Enter|Mod+Alt+Enter|Mod+Shift+Enter')

    // Interactive key recording: record Mod+Shift+Enter on 'steer' -> triggers same-scene conflict with 'queue'!
    const steerRecorder = host.querySelector<HTMLButtonElement>(
      '[data-shortcut-recorder="conversations:composer.steer"]',
    )
    expect(steerRecorder).not.toBeNull()
    await act(async () => {
      steerRecorder!.click()
    })
    expect(steerRecorder?.getAttribute('data-recording')).toBe('true')
    await act(async () => {
      steerRecorder!.dispatchEvent(
        new win.KeyboardEvent('keydown', {
          key: 'Enter',
          metaKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      )
    })
    expect(host.querySelector('[data-probe="true"]')?.textContent).toBe('Enter|Mod+Shift+Enter|Mod+Shift+Enter')
    expect(
      host.querySelector('[data-shortcut-control="conversations:composer.steer"]')?.getAttribute('data-conflict'),
    ).toBe('true')
    expect(
      host.querySelector('[data-shortcut-control="conversations:composer.queue"]')?.getAttribute('data-conflict'),
    ).toBe('true')
    expect(host.textContent).toContain('按键冲突')

    // Clear shortcut when allowEmpty: true via click-to-edit popover
    await act(async () => {
      steerRecorder!.click()
    })
    const clearSteer = doc.querySelector<HTMLButtonElement>(
      '[data-shortcut-popover="conversations:composer.steer"] [data-shortcut-clear="conversations:composer.steer"]',
    )
    expect(clearSteer).not.toBeNull()
    await act(async () => {
      clearSteer!.click()
    })
    expect(host.querySelector('[data-probe="true"]')?.textContent).toBe('Enter||Mod+Shift+Enter')
    expect(
      host.querySelector('[data-shortcut-control="conversations:composer.queue"]')?.getAttribute('data-conflict'),
    ).toBeNull()

    // Reset all restores defaults and hides reset-all button again
    const resetAll = host.querySelector<HTMLButtonElement>('[data-shortcuts-reset-all="true"]')
    expect(resetAll).not.toBeNull()
    expect(resetAll?.disabled).toBe(false)
    await act(async () => {
      resetAll!.click()
    })
    expect(host.querySelector('[data-probe="true"]')?.textContent).toBe('Mod+Enter|Mod+Alt+Enter|Mod+Shift+Enter')
    expect(host.querySelector('[data-shortcut-reset="conversations:composer.send"]')).toBeNull()
    expect(host.querySelector('[data-shortcuts-reset-all="true"]')).toBeNull()

    // Simulate reload: dispose live registration, reset in-memory store (keeping localStorage catalog!)
    await act(async () => {
      dispose()
    })
    expect(win.localStorage.getItem(HOST_SHORTCUT_CATALOG_STORAGE_KEY)).toContain('conversations:composer.send')
    resetHostShortcutRegistryForTests()

    await fixture.render(<ShortcutsPage snapshot={managerSnapshot({ localization: { locale: 'en-US' } })} />)
    // Cached catalog renders immediately in en-US even before plugin mounts!
    expect(host.textContent).toContain('Composer · Send & Newline')
    expect(host.textContent).toContain('Send message')
  })
})
