import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { validatePluginManifestContributionsV17 } from '../packages/cli/src/plugin-manifest-contributions-v17.js'
import {
  HOST_SHORTCUT_CATALOG_STORAGE_KEY,
  HOST_SHORTCUT_OVERRIDES_STORAGE_KEY,
  registerShortcutDefinitions,
  resetHostShortcutRegistryForTests,
  syncStaticManifestShortcuts,
  useShortcutBinding,
  useShortcutBindings,
} from '../packages/cli/src/renderer/host-ui/shortcut-registry.js'
import { StandaloneSettingsNavigation } from '../packages/cli/src/renderer/manager/components/StandaloneSettingsNavigation.js'
import { ShortcutsPage } from '../packages/cli/src/renderer/manager/pages/ShortcutsPage.js'
import { projectStaticManifestShortcuts } from '../packages/cli/src/renderer/runtime-static-contributions.js'
import type { PluginController } from '../packages/cli/src/renderer/runtime-shared.js'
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

describe('Settings → Shortcuts page, SchemaForm shortcut fields, and manifest contributions', () => {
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

  it('renders native SchemaForm shortcut fields cleanly at rest, edits via Host Popover, flags conflicts, and persists across reload', async () => {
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

    // Native SchemaForm shortcut primitive rows with zero clutter at rest and no admin scope switch for non-admins
    expect(host.querySelector('[data-shortcut-plugin-group="conversations"]')).not.toBeNull()
    expect(host.querySelector('[data-shortcut-plugin-group="notes"]')).not.toBeNull()
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(4)
    expect(host.textContent).toContain('对话输入 · 发送与换行')
    expect(host.textContent).toContain('对话运行中 · 引导与入队')
    expect(host.querySelector('[data-probe="true"]')?.textContent).toBe('Mod+Enter|Mod+Alt+Enter|Mod+Shift+Enter')
    expect(doc.querySelector('[data-shortcut-preset]')).toBeNull()
    expect(doc.querySelector('[data-shortcut-clear]')).toBeNull()
    expect(host.querySelector('[data-shortcuts-reset-all="true"]')).toBeNull()
    expect(host.querySelector('[data-shortcuts-scope-switch="true"]')).toBeNull()

    // Click keycap trigger for Send message -> opens anchored Host Popover with preset buttons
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

    // Reset all IconButton restores defaults and hides reset controls again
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

  it('validates and projects declarative v17 manifest contributions.shortcuts while letting runtime registrations take precedence', async () => {
    const contributions = validatePluginManifestContributionsV17({
      activation: 'on-route',
      shortcuts: [
        {
          id: 'composer.send',
          scene: {
            id: 'composer-idle',
            label: { 'zh-CN': '静态发送场景', 'en-US': 'Static Send Scene' },
            order: 10,
          },
          label: { 'zh-CN': '静态发送', 'en-US': 'Static Send' },
          defaultBinding: { mac: 'Enter', default: 'Mod+Enter' },
          allowedPresets: ['Enter', 'Mod+Enter'],
          order: 10,
        },
      ],
    })
    expect(contributions.shortcuts).toHaveLength(1)

    const fakeController = {
      status: 'active',
      item: { id: 'demo' },
      manifest: {
        schemaVersion: 17,
        name: 'Demo Plugin',
        contributions,
      },
    } as unknown as PluginController

    const projected = projectStaticManifestShortcuts([fakeController])
    expect(projected).toHaveLength(1)
    expect(projected[0]?.id).toBe('demo:composer.send')

    syncStaticManifestShortcuts(projected)
    await fixture.render(<ShortcutsPage snapshot={managerSnapshot({ localization: { locale: 'zh-CN' } })} />)
    expect(host.textContent).toContain('静态发送场景')
    expect(host.textContent).toContain('静态发送')

    // Live runtime registration takes precedence by id over static manifest declaration
    const disposeLive = registerShortcutDefinitions([
      {
        ...projected[0]!,
        label: { 'zh-CN': '运行时发送', 'en-US': 'Runtime Send' },
      },
    ])
    await act(async () => {})
    const fieldLabel = host.querySelector('.cxf-field-label-text')
    expect(fieldLabel?.textContent).toBe('运行时发送')

    await act(async () => {
      disposeLive()
    })
  })
})
