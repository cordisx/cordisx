import { describe, expect, it } from 'vitest'
import {
  HOST_SHORTCUTS_NAMESPACE,
  LayeredConfigEngine,
  validateUserLayerMutation,
} from '../packages/cli/src/config/layered-config.js'
import {
  isManagerDocumentAddress,
  readManagerAddress,
} from '../packages/cli/src/independent-manager/manager-document-address.js'
import { CORDISX_UI_MODULE, cordisXSharedModuleSource } from '../packages/cli/src/launcher/react-virtual-modules.js'
import {
  detectShortcutPlatform,
  findShortcutSceneConflicts,
  formatShortcutLabel,
  formatShortcutTokens,
  matchesShortcutEvent,
  normalizeShortcutBinding,
  normalizeShortcutFromEvent,
  parseShortcutBindings,
  resolveDefaultShortcutBinding,
  resolveLocalizedShortcutText,
} from '../packages/cli/src/shortcuts.js'
import {
  createImeCompositionGuard,
  isImeComposingKeyboardEvent,
  isPostCompositionEndConfirmKeyDown,
} from '../packages/cli/src/ime-composition.js'
import { isImePreAlignKeyDown } from '../packages/cli/src/renderer/host-ui/markdown-editor-ime-alignment.js'
import { buildShortcutSearchTokens } from '../packages/cli/src/renderer/manager/shortcut-search.js'
import { sanitizeShortcutDefinition } from '../packages/cli/src/shortcuts-catalog.js'

describe('Host keyboard shortcuts engine & layered config', () => {
  it('normalizes canonical bindings including bare Enter, modifier chords, and empty disabled bindings', () => {
    expect(normalizeShortcutBinding('enter')).toBe('Enter')
    expect(normalizeShortcutBinding('return')).toBe('Enter')
    expect(normalizeShortcutBinding('cmd+enter')).toBe('Mod+Enter')
    expect(normalizeShortcutBinding('shift+mod+enter')).toBe('Mod+Shift+Enter')
    expect(normalizeShortcutBinding('shift+alt+ctrl+meta+k')).toBe('Mod+Ctrl+Alt+Shift+K')
    expect(normalizeShortcutBinding('Shift+Enter')).toBe('Shift+Enter')
    expect(normalizeShortcutBinding('Alt+Enter')).toBe('Alt+Enter')
    expect(normalizeShortcutBinding('Ctrl+Enter')).toBe('Ctrl+Enter')
    expect(normalizeShortcutBinding('f5')).toBe('F5')
    expect(normalizeShortcutBinding('')).toBe('')
    expect(normalizeShortcutBinding('   ')).toBe('')
    // Bare printable typing keys and Shift+letter are rejected
    expect(normalizeShortcutBinding('a', 'Mod+Enter')).toBe('Mod+Enter')
    expect(normalizeShortcutBinding('Shift+A', 'Mod+Enter')).toBe('Mod+Enter')
    expect(normalizeShortcutBinding('Escape', 'Mod+Enter')).toBe('Mod+Enter')

    // Multi-chord bindings separated by `|`
    expect(normalizeShortcutBinding('enter|cmd+enter')).toBe('Enter | Mod+Enter')
    expect(normalizeShortcutBinding('Enter | Mod+Enter | enter')).toBe('Enter | Mod+Enter')
    expect(normalizeShortcutBinding('Enter | enter')).toBe('Enter')
    expect(parseShortcutBindings('Enter | Mod+Enter')).toEqual(['Enter', 'Mod+Enter'])
    expect(parseShortcutBindings('')).toEqual([])
    expect(normalizeShortcutBinding('Enter | InvalidKey', 'fallback')).toBe('fallback')
    expect(normalizeShortcutBinding('Enter | ', 'fallback')).toBe('fallback')
    expect(normalizeShortcutBinding('F1|F2|F3|F4|F5|F6|F7', 'fallback')).toBe('fallback')
    expect(normalizeShortcutBinding('F1|F2|F3|F4|F5|F6')).toBe('F1 | F2 | F3 | F4 | F5 | F6')
  })

  it('resolves platform-specific defaults and detects platform', () => {
    expect(detectShortcutPlatform({ platform: 'MacIntel' })).toBe('mac')
    expect(detectShortcutPlatform({ platform: 'Win32' })).toBe('other')
    expect(resolveDefaultShortcutBinding('Mod+Enter', 'mac')).toBe('Mod+Enter')
    expect(resolveDefaultShortcutBinding({ mac: 'Mod+Enter', default: 'Ctrl+Enter' }, 'mac')).toBe('Mod+Enter')
    expect(resolveDefaultShortcutBinding({ mac: 'Mod+Enter', default: 'Ctrl+Enter' }, 'other')).toBe('Ctrl+Enter')
  })

  it('matches keyboard events per platform, handles macOS Option key codes, and ignores IME composition', () => {
    expect(matchesShortcutEvent({ key: 'Enter' }, 'Enter', 'mac')).toBe(true)
    expect(matchesShortcutEvent({ key: 'Enter', shiftKey: true }, 'Enter', 'mac')).toBe(false)
    expect(matchesShortcutEvent({ key: 'Enter', metaKey: true }, 'Mod+Enter', 'mac')).toBe(true)
    expect(matchesShortcutEvent({ key: 'Enter', ctrlKey: true }, 'Mod+Enter', 'mac')).toBe(false)
    expect(matchesShortcutEvent({ key: 'Enter', ctrlKey: true }, 'Ctrl+Enter', 'mac')).toBe(true)
    expect(matchesShortcutEvent({ key: 'Enter', ctrlKey: true }, 'Mod+Enter', 'other')).toBe(true)
    expect(matchesShortcutEvent({ key: 'Enter', metaKey: true }, 'Mod+Enter', 'other')).toBe(false)

    // macOS Option+S produces composed char `ß`, resolved via physical `code: 'KeyS'`
    expect(matchesShortcutEvent({ key: 'ß', code: 'KeyS', altKey: true }, 'Alt+S', 'mac')).toBe(true)

    // IME composition must always be ignored
    expect(matchesShortcutEvent({ key: 'Enter', isComposing: true }, 'Enter', 'mac')).toBe(false)
    expect(matchesShortcutEvent({ key: 'Enter', nativeEvent: { isComposing: true } }, 'Enter', 'mac')).toBe(false)
    expect(matchesShortcutEvent({ key: 'Enter', keyCode: 229 }, 'Enter', 'mac')).toBe(false)

    // Multi-chord matching matches ANY chord
    expect(matchesShortcutEvent({ key: 'Enter' }, 'Enter | Mod+Enter', 'mac')).toBe(true)
    expect(matchesShortcutEvent({ key: 'Enter', metaKey: true }, 'Enter | Mod+Enter', 'mac')).toBe(true)
    expect(matchesShortcutEvent({ key: 'Enter', ctrlKey: true }, 'Enter | Mod+Enter', 'mac')).toBe(false)
    expect(matchesShortcutEvent({ key: 'Enter', ctrlKey: true }, 'Enter | Mod+Enter', 'other')).toBe(true)
    expect(matchesShortcutEvent({ key: 'Enter', shiftKey: true }, 'Enter | Mod+Enter', 'mac')).toBe(false)
  })

  it('captures keyboard events into canonical bindings for key recording', () => {
    expect(normalizeShortcutFromEvent({ key: 'Enter' }, 'mac')).toBe('Enter')
    expect(normalizeShortcutFromEvent({ key: 'Enter', metaKey: true }, 'mac')).toBe('Mod+Enter')
    expect(normalizeShortcutFromEvent({ key: 'Enter', ctrlKey: true }, 'mac')).toBe('Ctrl+Enter')
    expect(normalizeShortcutFromEvent({ key: 'Enter', ctrlKey: true }, 'other')).toBe('Mod+Enter')
    expect(normalizeShortcutFromEvent({ key: 'Enter', metaKey: true, shiftKey: true }, 'mac')).toBe('Mod+Shift+Enter')
    expect(normalizeShortcutFromEvent({ key: 'Backspace' }, 'mac')).toBe('')
    expect(normalizeShortcutFromEvent({ key: 'Delete' }, 'other')).toBe('')
    expect(normalizeShortcutFromEvent({ key: 'Escape' }, 'mac')).toBeUndefined()
    expect(normalizeShortcutFromEvent({ key: 'Meta', metaKey: true }, 'mac')).toBeUndefined()
    expect(normalizeShortcutFromEvent({ key: 'a' }, 'mac')).toBeUndefined()
    expect(normalizeShortcutFromEvent({ key: 'Enter', isComposing: true }, 'mac')).toBeUndefined()
  })

  it('formats platform-appropriate keycap tokens and labels', () => {
    expect(formatShortcutTokens('Enter', 'mac')).toEqual(['↵'])
    expect(formatShortcutLabel('Enter', 'mac')).toBe('↵')
    expect(formatShortcutTokens('Mod+Enter', 'mac')).toEqual(['⌘', '↵'])
    expect(formatShortcutLabel('Mod+Enter', 'mac')).toBe('⌘ ↵')
    expect(formatShortcutLabel('Shift+Enter', 'mac')).toBe('⇧ ↵')
    expect(formatShortcutLabel('Mod+Shift+Enter', 'mac')).toBe('⌘ ⇧ ↵')
    expect(formatShortcutLabel('Ctrl+Enter', 'mac')).toBe('⌃ ↵')

    expect(formatShortcutTokens('Enter', 'other')).toEqual(['Enter'])
    expect(formatShortcutLabel('Enter', 'other')).toBe('Enter')
    expect(formatShortcutTokens('Mod+Enter', 'other')).toEqual(['Ctrl', 'Enter'])
    expect(formatShortcutLabel('Mod+Enter', 'other')).toBe('Ctrl + Enter')
    expect(formatShortcutLabel('Shift+Enter', 'other')).toBe('Shift + Enter')
    expect(formatShortcutLabel('Enter | Mod+Enter', 'mac')).toBe('↵ / ⌘ ↵')
    expect(formatShortcutLabel('Enter | Mod+Enter', 'other')).toBe('Enter / Ctrl + Enter')
    expect(formatShortcutLabel('', 'mac')).toBe('')
  })

  it('builds rich search alias tokens for mac, non-mac, and unset bindings', () => {
    const macModEnter = buildShortcutSearchTokens('Mod+Enter', 'mac')
    expect(macModEnter).toContain('cmd')
    expect(macModEnter).toContain('⌘')
    expect(macModEnter).toContain('enter')
    expect(macModEnter).toContain('回车')
    expect(macModEnter).toContain('↵')

    const otherModEnter = buildShortcutSearchTokens('Mod+Enter', 'other')
    expect(otherModEnter).toContain('ctrl')
    expect(otherModEnter).toContain('control')
    expect(otherModEnter).not.toContain('cmd')

    const macAltEnter = buildShortcutSearchTokens('Alt+Enter', 'mac')
    expect(macAltEnter).toContain('opt')
    expect(macAltEnter).toContain('option')
    expect(macAltEnter).toContain('⌥')

    const shiftArrow = buildShortcutSearchTokens('Shift+ArrowUp', 'mac')
    expect(shiftArrow).toContain('shift')
    expect(shiftArrow).toContain('⇧')
    expect(shiftArrow).toContain('up')
    expect(shiftArrow).toContain('↑')

    expect(buildShortcutSearchTokens('', 'mac')).toEqual(['未设置', 'unset', 'empty'])

    const multiTokens = buildShortcutSearchTokens('Enter | Mod+Enter', 'mac')
    expect(multiTokens).toContain('enter')
    expect(multiTokens).toContain('cmd')
    expect(multiTokens).toContain('⌘ ↵')
    expect(multiTokens).toContain('↵')
  })

  it('resolves localized labels and detects conflicts strictly within the same plugin + scene', () => {
    expect(resolveLocalizedShortcutText({ 'zh-CN': '发送消息', 'en-US': 'Send message' }, 'zh-CN')).toBe('发送消息')
    expect(resolveLocalizedShortcutText({ 'zh-CN': '发送消息', 'en-US': 'Send message' }, 'en-US')).toBe('Send message')
    expect(resolveLocalizedShortcutText('Plain', 'zh-CN')).toBe('Plain')

    const conflicts = findShortcutSceneConflicts([
      {
        id: 'conversations:composer.steer',
        pluginId: 'conversations',
        sceneId: 'composer-running',
        binding: 'Mod+Enter',
      },
      {
        id: 'conversations:composer.queue',
        pluginId: 'conversations',
        sceneId: 'composer-running',
        binding: 'Mod+Enter',
      },
      // Same binding in a DIFFERENT scene does not conflict
      { id: 'conversations:composer.send', pluginId: 'conversations', sceneId: 'composer-idle', binding: 'Mod+Enter' },
      // Same binding in a DIFFERENT plugin does not conflict
      { id: 'other:composer.send', pluginId: 'other', sceneId: 'composer-running', binding: 'Mod+Enter' },
      // Empty bindings never conflict
      { id: 'conversations:composer.a', pluginId: 'conversations', sceneId: 'composer-running', binding: '' },
      { id: 'conversations:composer.b', pluginId: 'conversations', sceneId: 'composer-running', binding: '' },
    ])

    expect(conflicts).toEqual({
      'conversations:composer.steer': ['conversations:composer.queue'],
      'conversations:composer.queue': ['conversations:composer.steer'],
    })

    // Per-chord conflicts across multi-binding shortcuts (no duplicate peer IDs)
    const multiConflicts = findShortcutSceneConflicts([
      {
        id: 'conversations:composer.a',
        pluginId: 'conversations',
        sceneId: 'composer-running',
        binding: 'Enter | Mod+Enter',
      },
      {
        id: 'conversations:composer.b',
        pluginId: 'conversations',
        sceneId: 'composer-running',
        binding: 'Mod+Enter | Enter',
      },
    ])
    expect(multiConflicts).toEqual({
      'conversations:composer.a': ['conversations:composer.b'],
      'conversations:composer.b': ['conversations:composer.a'],
    })
  })

  it('validates and persists host.shortcuts layered config overrides & catalog', async () => {
    const engine = new LayeredConfigEngine({
      platformProvider: {
        layer: 'platform',
        read: () => ({
          values: {
            overrides: { 'conversations:composer.send': 'Enter' },
          },
        }),
      },
      userProvider: {
        layer: 'user',
        read: () => ({
          values: {
            overrides: { 'conversations:composer.send': 'cmd+enter' },
            catalog: {
              'conversations:composer.send': {
                id: 'conversations:composer.send',
                pluginId: 'conversations',
                pluginLabel: { 'zh-CN': '对话', 'en-US': 'Conversations' },
                scene: { id: 'composer-idle', label: { 'zh-CN': '对话输入', 'en-US': 'Composer' } },
                label: { 'zh-CN': '发送消息', 'en-US': 'Send message' },
                defaultBinding: 'Mod+Enter',
                allowedPresets: ['Enter', 'Mod+Enter'],
              },
            },
          },
        }),
      },
    })

    const resolved = await engine.resolve({ namespace: HOST_SHORTCUTS_NAMESPACE, accountId: 'acct-1' })
    expect(resolved?.effective).toEqual({
      overrides: { 'conversations:composer.send': 'Mod+Enter' },
      catalog: {
        'conversations:composer.send': sanitizeShortcutDefinition({
          id: 'conversations:composer.send',
          pluginId: 'conversations',
          pluginLabel: { 'zh-CN': '对话', 'en-US': 'Conversations' },
          scene: { id: 'composer-idle', label: { 'zh-CN': '对话输入', 'en-US': 'Composer' } },
          label: { 'zh-CN': '发送消息', 'en-US': 'Send message' },
          defaultBinding: 'Mod+Enter',
          allowedPresets: ['Enter', 'Mod+Enter'],
        }),
      },
    })

    const spec = engine.getNamespaceSpec(HOST_SHORTCUTS_NAMESPACE)!
    const invalid = validateUserLayerMutation({
      spec,
      currentResolution: resolved!,
      values: { overrides: { 'conversations:composer.send': 'not-a-valid-key' } },
    })
    expect(invalid.ok).toBe(false)
  })

  it('wires /manager/shortcuts route and exports shortcut SDK from cordisx/ui virtual module', () => {
    expect(readManagerAddress('/manager/shortcuts')).toEqual({ kind: 'shortcuts' })
    expect(isManagerDocumentAddress('/manager/shortcuts')).toBe(true)

    const uiSource = cordisXSharedModuleSource(CORDISX_UI_MODULE)
    for (
      const symbol of [
        'registerShortcutDefinitions',
        'useRegisteredShortcuts',
        'getShortcutBinding',
        'useShortcutBinding',
        'useShortcutBindings',
        'setShortcutOverride',
        'resetShortcutOverride',
        'resetAllShortcutOverrides',
        'matchesShortcutEvent',
        'parseShortcutBindings',
        'formatShortcutLabel',
        'formatShortcutTokens',
        'normalizeShortcutFromEvent',
      ]
    ) {
      expect(uiSource).toContain(`export const ${symbol} = runtime.ui.${symbol};`)
    }
  })

  it('guards all IME composition keydown paths including macOS compositionend-before-keydown(Enter)', () => {
    expect(isImeComposingKeyboardEvent({ key: 'Enter', isComposing: true })).toBe(true)
    expect(isImeComposingKeyboardEvent({ key: 'Enter', nativeEvent: { isComposing: true } })).toBe(true)
    expect(isImeComposingKeyboardEvent({ key: 'Enter', keyCode: 229 })).toBe(true)
    expect(isImeComposingKeyboardEvent({ key: 'Enter', nativeEvent: { keyCode: 229 } })).toBe(true)
    expect(isImeComposingKeyboardEvent({ key: 'Process', code: 'Enter' })).toBe(true)
    expect(matchesShortcutEvent({ key: 'Process', code: 'Enter' }, 'Enter', 'mac')).toBe(false)

    // Controlled clock for deterministic post-compositionend grace testing.
    let clock = 1_000
    const guard = createImeCompositionGuard({ graceMs: 100, now: () => clock })

    // 1. Standard Chrome/Firefox order: Enter arrives during active composition (even with isComposing: false).
    guard.onCompositionStart()
    const inCompEnter = { key: 'Enter', code: 'Enter', keyCode: 13, isComposing: false }
    expect(guard.onKeyDown(inCompEnter)).toBe(true)
    expect(inCompEnter.isComposing).toBe(true)
    guard.onCompositionEnd()
    // Next Enter immediately after compositionend submits with zero lag because confirming Enter was already seen.
    const nextSubmitEnter = { key: 'Enter', code: 'Enter', keyCode: 13, isComposing: false }
    expect(guard.onKeyDown(nextSubmitEnter)).toBe(false)

    // 2. macOS WebKit/Chromium order: compositionend fires BEFORE confirming keydown(Enter, isComposing: false).
    clock = 2_000
    guard.onCompositionStart()
    guard.onCompositionUpdate()
    guard.onCompositionEnd()
    clock += 12
    const macConfirmEnter = { key: 'Enter', code: 'Enter', keyCode: 13, isComposing: false }
    expect(guard.onKeyDown(macConfirmEnter)).toBe(true)
    expect(macConfirmEnter.isComposing).toBe(true)
    expect(matchesShortcutEvent(macConfirmEnter, 'Enter', 'mac')).toBe(false)
    expect(isPostCompositionEndConfirmKeyDown(macConfirmEnter)).toBe(true)
    expect(isImePreAlignKeyDown(macConfirmEnter as unknown as KeyboardEvent)).toBe(false)
    // Idempotent when multiple listeners inspect the same confirming KeyboardEvent.
    expect(guard.onKeyDown(macConfirmEnter)).toBe(true)
    // Consumed on the single confirming Enter, so a second Enter 10ms later submits immediately.
    clock += 10
    expect(guard.onKeyDown({ key: 'Enter', code: 'Enter', keyCode: 13, isComposing: false })).toBe(false)

    // 3. Space/digit candidate commit release clears the grace window immediately, while pinyin letter keyup does not.
    clock = 3_000
    guard.onCompositionStart()
    guard.onCompositionEnd()
    guard.onKeyUp({ key: 'o', code: 'KeyO' })
    clock += 10
    expect(guard.onKeyDown({ key: 'Enter', code: 'Enter', keyCode: 13, isComposing: false })).toBe(true)

    clock = 4_000
    guard.onCompositionStart()
    guard.onCompositionEnd()
    guard.onKeyUp({ key: ' ', code: 'Space' })
    clock += 10
    expect(guard.onKeyDown({ key: 'Enter', code: 'Enter', keyCode: 13, isComposing: false })).toBe(false)

    // 4. Grace window expires cleanly after graceMs, and blur resets stuck composition state.
    clock = 5_000
    guard.onCompositionStart()
    guard.onCompositionEnd()
    clock += 120
    expect(guard.onKeyDown({ key: 'Enter', code: 'Enter', keyCode: 13, isComposing: false })).toBe(false)

    guard.onCompositionStart()
    guard.reset()
    expect(guard.onKeyDown({ key: 'Enter', code: 'Enter', keyCode: 13, isComposing: false })).toBe(false)
  })
})
