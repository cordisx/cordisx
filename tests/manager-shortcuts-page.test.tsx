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
    const sendTrigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>(
        '[data-shortcut-recorder="conversations:composer.send"]',
      )
      expect(button).not.toBeNull()
      return button!
    })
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
    let disposeLive!: () => void
    await act(async () => {
      disposeLive = registerShortcutDefinitions([
        {
          ...projected[0]!,
          label: { 'zh-CN': '运行时发送', 'en-US': 'Runtime Send' },
        },
      ])
    })
    const fieldLabel = host.querySelector('.cxf-field-label-text')
    expect(fieldLabel?.textContent).toBe('运行时发送')

    await act(async () => {
      disposeLive()
    })
  })

  it('uses shared ManagerBrowseSearch defaults, supports clear/Esc recovery, and closes open recorder cleanly on search focus', async () => {
    const dispose = registerShortcutDefinitions(SAMPLE_SHORTCUTS)
    await fixture.render(<ShortcutsPage snapshot={managerSnapshot({ localization: { locale: 'zh-CN' } })} />)

    const toolbar = host.querySelector<HTMLElement>('.cxh-search-toolbar[role="search"]')
    const field = toolbar?.querySelector<HTMLElement>('.cxh-search-field')
    const input = field?.querySelector<HTMLInputElement>('input[type="search"]')
    expect(toolbar).not.toBeNull()
    expect(field?.getAttribute('data-variant')).toBe('ghost')
    expect(field?.getAttribute('data-size')).toBe('default')
    expect(input?.getAttribute('aria-label')).toBe('搜索快捷键')

    // Open a ShortcutRecorder, then focus search input -> recorder closes cleanly and never swallows typing
    const sendTrigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>(
        '[data-shortcut-recorder="conversations:composer.send"]',
      )
      expect(button).not.toBeNull()
      return button!
    })
    await act(async () => {
      sendTrigger!.click()
    })
    expect(sendTrigger?.getAttribute('data-recording')).toBe('true')
    await act(async () => {
      input!.focus()
    })
    expect(sendTrigger?.getAttribute('data-recording')).toBeNull()
    expect(doc.activeElement).toBe(input)

    // Filter to matching item and verify clear with Escape
    await fixture.type('.cxh-search-field input', '笔记')
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(1)
    expect(host.textContent).toContain('保存笔记')
    const clearBtn = field?.querySelector<HTMLButtonElement>('.cxh-search-clear')
    expect(clearBtn?.getAttribute('aria-label')).toBe('清除搜索')

    await act(async () => {
      input!.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(input!.value).toBe('')
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(4)

    // Unmatched search renders EmptyState with shared "清除搜索" recovery button
    await fixture.type('.cxh-search-field input', 'does-not-exist-xyz')
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(0)
    const emptyState = host.querySelector<HTMLElement>('.cxh-empty-state[data-empty-state="search"]')
    expect(emptyState).not.toBeNull()
    const recoveryButton = emptyState?.querySelector<HTMLButtonElement>('button')
    expect(recoveryButton?.textContent?.trim()).toBe('清除搜索')
    await act(async () => {
      recoveryButton!.click()
    })
    expect(input!.value).toBe('')
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(4)

    await act(async () => {
      dispose()
    })
  })

  it('exposes row-level edit/record and delete actions, live modifier preview, and respects allowEmpty: false', async () => {
    const dispose = registerShortcutDefinitions([
      ...SAMPLE_SHORTCUTS,
      {
        id: 'system:required.action',
        pluginId: 'system',
        pluginLabel: { 'zh-CN': '系统', 'en-US': 'System' },
        scene: { id: 'global', label: { 'zh-CN': '全局', 'en-US': 'Global' } },
        label: { 'zh-CN': '必填操作', 'en-US': 'Required action' },
        defaultBinding: 'Mod+K',
        allowEmpty: false,
      },
    ])
    await fixture.render(<ShortcutsPage snapshot={managerSnapshot({ localization: { locale: 'zh-CN' } })} />)

    // Row-level edit and delete icons live in the title label row (NOT beside the right-side keycap)
    const sendEdit = await vi.waitFor(() => {
      const btn = host.querySelector<HTMLButtonElement>('[data-shortcut-edit="conversations:composer.send"]')
      expect(btn).not.toBeNull()
      return btn!
    })
    const sendDelete = host.querySelector<HTMLButtonElement>('[data-shortcut-delete="conversations:composer.send"]')
    expect(sendDelete).not.toBeNull()
    expect(sendEdit.closest('.cxf-label-row')).not.toBeNull()
    expect(sendEdit.closest('[data-shortcut-label-actions="conversations:composer.send"]')).not.toBeNull()
    expect(sendEdit.closest('.cxh-shortcut-control')).toBeNull()
    expect(sendDelete!.closest('.cxf-label-row')).not.toBeNull()
    expect(sendDelete!.closest('.cxh-shortcut-control')).toBeNull()
    // allowEmpty: false hides row delete icon
    expect(host.querySelector('[data-shortcut-delete="system:required.action"]')).toBeNull()

    // Click row edit button -> opens Popover with live recording stage
    await act(async () => {
      sendEdit.click()
    })
    const stage = doc.querySelector<HTMLElement>('[data-shortcut-record-stage="conversations:composer.send"]')
    expect(stage).not.toBeNull()

    // Holding modifiers shows live keycap preview, releasing clears it
    await act(async () => {
      doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }))
    })
    expect(stage?.querySelector('[data-shortcut-held-mods="⌘"]')).not.toBeNull()
    await act(async () => {
      doc.dispatchEvent(
        new win.KeyboardEvent('keydown', { key: 'Shift', metaKey: true, shiftKey: true, bubbles: true }),
      )
    })
    expect(stage?.querySelector('[data-shortcut-held-mods="⌘+⇧"]')).not.toBeNull()
    await act(async () => {
      doc.dispatchEvent(new win.KeyboardEvent('keyup', { key: 'Shift', metaKey: true, bubbles: true }))
    })
    expect(stage?.querySelector('[data-shortcut-held-mods="⌘"]')).not.toBeNull()
    await act(async () => {
      doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }))
    })
    // Still closed/clean on pressing modifier+Enter (matches default Mod+Enter)
    expect(doc.querySelector('[data-shortcut-record-stage="conversations:composer.send"]')).toBeNull()

    // Clicking edit again while open cleanly toggles closed (no double-toggle)
    await act(async () => {
      sendEdit.click()
    })
    expect(doc.querySelector('[data-shortcut-record-stage="conversations:composer.send"]')).not.toBeNull()
    await act(async () => {
      sendEdit.dispatchEvent(new win.Event('pointerdown', { bubbles: true }))
      sendEdit.click()
    })
    expect(doc.querySelector('[data-shortcut-record-stage="conversations:composer.send"]')).toBeNull()

    // Row-level delete clears shortcut even without explicit allowEmpty: true
    await act(async () => {
      sendDelete!.click()
    })
    expect(
      host.querySelector('[data-shortcut-control="conversations:composer.send"]')?.getAttribute('data-shortcut-value'),
    ).toBe('')
    expect(host.querySelector('[data-shortcut-recorder="conversations:composer.send"]')?.textContent).toContain(
      '未设置',
    )
    expect(host.querySelector('[data-shortcut-delete="conversations:composer.send"]')).toBeNull()
    const sendReset = host.querySelector<HTMLButtonElement>('[data-shortcut-reset="conversations:composer.send"]')
    expect(sendReset).not.toBeNull()
    expect(sendReset!.closest('.cxf-label-row')).not.toBeNull()
    expect(sendReset!.closest('.cxh-shortcut-control')).toBeNull()
    await act(async () => {
      sendReset!.click()
    })
    expect(
      host.querySelector('[data-shortcut-control="conversations:composer.send"]')?.getAttribute('data-shortcut-value'),
    ).toBe('Mod+Enter')

    // allowEmpty: false rejects Backspace clear while recording
    const requiredEdit = host.querySelector<HTMLButtonElement>('[data-shortcut-edit="system:required.action"]')!
    await act(async () => {
      requiredEdit.click()
    })
    expect(doc.querySelector('[data-shortcut-clear="system:required.action"]')).toBeNull()
    await act(async () => {
      doc.dispatchEvent(
        new win.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }),
      )
    })
    expect(
      host.querySelector('[data-shortcut-control="system:required.action"]')?.getAttribute('data-shortcut-value'),
    ).toBe('Mod+K')
    expect(
      doc.querySelector('[data-shortcut-record-stage="system:required.action"]')?.getAttribute('data-invalid'),
    ).toBe('true')

    await act(async () => {
      dispose()
    })
  })

  it('supports search-by-shortcut key recording and alias/unset text queries', async () => {
    const dispose = registerShortcutDefinitions(SAMPLE_SHORTCUTS)
    await fixture.render(<ShortcutsPage snapshot={managerSnapshot({ localization: { locale: 'zh-CN' } })} />)

    const keySearchBtn = host.querySelector<HTMLButtonElement>('[data-shortcuts-key-search="true"]')
    const input = host.querySelector<HTMLInputElement>('.cxh-search-field input[type="search"]')
    expect(keySearchBtn).not.toBeNull()
    expect(input).not.toBeNull()

    // Activate key-search recording and press Alt+Enter -> filters strictly to Mod+Alt+Enter
    await act(async () => {
      keySearchBtn!.click()
    })
    expect(keySearchBtn?.getAttribute('aria-pressed')).toBe('true')
    await act(async () => {
      doc.dispatchEvent(
        new win.KeyboardEvent('keydown', {
          key: 'Enter',
          metaKey: true,
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      )
    })
    expect(input!.value).toBe('⌘ ⌥ ↵')
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(1)
    expect(host.textContent).toContain('直接引导')

    // Press bare Enter -> no match -> EmptyState recovery clears key filter and exits recording
    await act(async () => {
      doc.dispatchEvent(
        new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
    })
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(0)
    const emptyRecovery = host.querySelector<HTMLButtonElement>('.cxh-empty-state[data-empty-state="search"] button')
    expect(emptyRecovery?.textContent?.trim()).toBe('清除搜索')
    await act(async () => {
      emptyRecovery!.click()
    })
    expect(keySearchBtn?.getAttribute('aria-pressed')).toBe('false')
    expect(input!.value).toBe('')
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(4)

    // Backspace inside key-search mode clears filter; Escape exits recording
    await act(async () => {
      keySearchBtn!.click()
    })
    await act(async () => {
      doc.dispatchEvent(
        new win.KeyboardEvent('keydown', {
          key: 'S',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      )
    })
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(1)
    expect(host.textContent).toContain('保存笔记')
    await act(async () => {
      doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }))
    })
    expect(input!.value).toBe('')
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(4)
    await act(async () => {
      doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(keySearchBtn?.getAttribute('aria-pressed')).toBe('false')

    // Smart text alias matching: cmd+enter, opt+enter, option enter, 未设置
    await fixture.type('.cxh-search-field input', 'cmd+enter')
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(1)
    expect(host.textContent).toContain('发送消息')

    await fixture.type('.cxh-search-field input', 'option enter')
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(1)
    expect(host.textContent).toContain('直接引导')

    await fixture.type('.cxh-search-field input', 'opt+enter')
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(1)
    expect(host.textContent).toContain('直接引导')

    // Clear search, delete one shortcut, then search "未设置"
    await fixture.type('.cxh-search-field input', '')
    const queueDelete = await vi.waitFor(() => {
      const btn = host.querySelector<HTMLButtonElement>('[data-shortcut-delete="conversations:composer.queue"]')
      expect(btn).not.toBeNull()
      return btn!
    })
    await act(async () => {
      queueDelete.click()
    })
    await fixture.type('.cxh-search-field input', '未设置')
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(1)
    expect(host.textContent).toContain('加入队列')

    await act(async () => {
      dispose()
    })
  })

  it('supports multi-binding shortcuts: rendering, adding via +, editing/deleting single slot, clearing all, and key-search matching', async () => {
    const dispose = registerShortcutDefinitions([
      {
        id: 'conversations:composer.send',
        pluginId: 'conversations',
        pluginLabel: { 'zh-CN': '对话', 'en-US': 'Conversations' },
        scene: { id: 'composer-send', label: { 'zh-CN': '发送与换行', 'en-US': 'Send & Newline' } },
        label: { 'zh-CN': '发送消息', 'en-US': 'Send message' },
        defaultBinding: 'Enter | Mod+Enter',
        allowedPresets: ['Enter', 'Mod+Enter', 'Ctrl+Enter'],
      },
    ])
    await fixture.render(<ShortcutsPage snapshot={managerSnapshot({ localization: { locale: 'zh-CN' } })} />)

    // Both chords render separately with `/` separator
    const slot0 = await vi.waitFor(() => {
      const btn = host.querySelector<HTMLButtonElement>(
        '[data-shortcut-chord-btn="conversations:composer.send"][data-shortcut-chord-index="0"]',
      )
      expect(btn).not.toBeNull()
      return btn!
    })
    const slot1 = host.querySelector<HTMLButtonElement>(
      '[data-shortcut-chord-btn="conversations:composer.send"][data-shortcut-chord-index="1"]',
    )
    expect(slot1).not.toBeNull()
    expect(slot0.getAttribute('data-shortcut-chord')).toBe('Enter')
    expect(slot1?.getAttribute('data-shortcut-chord')).toBe('Mod+Enter')

    // Click `+` to add a 3rd binding without overwriting existing ones
    const addBtn = host.querySelector<HTMLButtonElement>('[data-shortcut-add="conversations:composer.send"]')
    expect(addBtn).not.toBeNull()
    await act(async () => {
      addBtn!.click()
    })
    expect(doc.querySelector('[data-shortcut-add-slot="conversations:composer.send"]')).not.toBeNull()
    await act(async () => {
      doc.dispatchEvent(
        new win.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }),
      )
    })
    expect(
      host.querySelector('[data-shortcut-control="conversations:composer.send"]')?.getAttribute('data-shortcut-value'),
    ).toBe('Enter | Mod+Enter | Ctrl+Enter')

    // Click slot 0 and click `删除此快捷键` -> removes ONLY slot 0
    await act(async () => {
      slot0.click()
    })
    const removeSingle = doc.querySelector<HTMLButtonElement>('[data-shortcut-clear="conversations:composer.send"]')
    expect(removeSingle?.textContent).toBe('删除此快捷键')
    await act(async () => {
      removeSingle!.click()
    })
    expect(
      host.querySelector('[data-shortcut-control="conversations:composer.send"]')?.getAttribute('data-shortcut-value'),
    ).toBe('Mod+Enter | Ctrl+Enter')

    // Delete single remaining slot via Backspace after deleting Ctrl+Enter
    const updatedSlot1 = host.querySelector<HTMLButtonElement>(
      '[data-shortcut-chord-btn="conversations:composer.send"][data-shortcut-chord-index="1"]',
    )!
    await act(async () => {
      updatedSlot1.click()
    })
    await act(async () => {
      doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }))
    })
    expect(
      host.querySelector('[data-shortcut-control="conversations:composer.send"]')?.getAttribute('data-shortcut-value'),
    ).toBe('Mod+Enter')

    // Reset restores both defaults
    const resetBtn = host.querySelector<HTMLButtonElement>('[data-shortcut-reset="conversations:composer.send"]')!
    await act(async () => {
      resetBtn.click()
    })
    expect(
      host.querySelector('[data-shortcut-control="conversations:composer.send"]')?.getAttribute('data-shortcut-value'),
    ).toBe('Enter | Mod+Enter')

    // Key-search pressing Mod+Enter matches the multi-binding shortcut
    const keySearchBtn = host.querySelector<HTMLButtonElement>('[data-shortcuts-key-search="true"]')!
    await act(async () => {
      keySearchBtn.click()
    })
    await act(async () => {
      doc.dispatchEvent(
        new win.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }),
      )
    })
    expect(host.querySelectorAll('.cxf-item[data-primitive="shortcut"]').length).toBe(1)
    expect(host.textContent).toContain('发送消息')

    // Clear all via row delete icon (clear key filter first so the unset row stays visible)
    await act(async () => {
      doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }))
      doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    const deleteAll = host.querySelector<HTMLButtonElement>('[data-shortcut-delete="conversations:composer.send"]')!
    await act(async () => {
      deleteAll.click()
    })
    expect(
      host.querySelector('[data-shortcut-control="conversations:composer.send"]')?.getAttribute('data-shortcut-value'),
    ).toBe('')

    await act(async () => {
      dispose()
    })
  })
})
