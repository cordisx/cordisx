/**
 * Pure, zero-DOM-dependency keyboard shortcut engine shared across Host,
 * Settings, layered config validation, and plugins (`cordisx/ui`).
 */

export type ShortcutPlatform = 'mac' | 'other'

export type LocalizedShortcutText =
  | string
  | Readonly<{
    readonly 'zh-CN'?: string
    readonly 'en-US'?: string
    readonly default?: string
  }>

export type PlatformShortcutDefault =
  | string
  | Readonly<{
    readonly mac?: string
    readonly default: string
  }>

export interface ShortcutSceneDescriptor {
  readonly id: string
  readonly label: LocalizedShortcutText
  readonly description?: LocalizedShortcutText
  readonly order?: number
}

export interface ShortcutDefinition {
  readonly id: string
  readonly pluginId: string
  readonly pluginLabel: LocalizedShortcutText
  readonly scene: ShortcutSceneDescriptor
  readonly label: LocalizedShortcutText
  readonly description?: LocalizedShortcutText
  readonly defaultBinding: PlatformShortcutDefault
  readonly allowedPresets?: readonly string[]
  readonly restrictToPresets?: boolean
  readonly allowEmpty?: boolean
  readonly order?: number
}

export interface ShortcutKeyboardEventLike {
  readonly key: string
  readonly code?: string
  readonly metaKey?: boolean
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly keyCode?: number
  readonly isComposing?: boolean
  readonly nativeEvent?: { readonly isComposing?: boolean; readonly keyCode?: number }
}

export interface ParsedShortcutBinding {
  readonly mod: boolean
  readonly ctrl: boolean
  readonly alt: boolean
  readonly shift: boolean
  readonly key: string
}

export interface ShortcutConflictEntry {
  readonly id: string
  readonly pluginId: string
  readonly sceneId: string
  readonly binding: string
}

export const SHORTCUT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u
export const SHORTCUT_PART_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/u
export const MAX_SHORTCUT_CATALOG_ENTRIES = 256
export const MAX_SHORTCUT_OVERRIDES = 256

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])
const BARE_MODS = new Set(
  'Meta Control Alt Shift OS Hyper Super CapsLock Fn FnLock NumLock ScrollLock Dead Process Unidentified'.split(' '),
)
const BARE_OK = new Set('Enter Tab F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 F11 F12'.split(' '))
const SHIFT_OK = new Set([...BARE_OK, 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])
const PUNCT = new Set([',', '.', '/', ';', '[', ']', '\\', '-', '=', '`'])
const KEY_ALIASES: Readonly<Record<string, string>> = {
  enter: 'Enter',
  return: 'Enter',
  '↵': 'Enter',
  tab: 'Tab',
  '⇥': 'Tab',
  ' ': 'Space',
  space: 'Space',
  spacebar: 'Space',
  arrowup: 'ArrowUp',
  up: 'ArrowUp',
  '↑': 'ArrowUp',
  arrowdown: 'ArrowDown',
  down: 'ArrowDown',
  '↓': 'ArrowDown',
  arrowleft: 'ArrowLeft',
  left: 'ArrowLeft',
  '←': 'ArrowLeft',
  arrowright: 'ArrowRight',
  right: 'ArrowRight',
  '→': 'ArrowRight',
}
const CODE_MAP: Readonly<Record<string, string>> = {
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Tab: 'Tab',
  Space: 'Space',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
}
const MAC_SYM: Readonly<Record<string, string>> = {
  Enter: '↵',
  Tab: '⇥',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
}
const OTHER_SYM: Readonly<Record<string, string>> = {
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
}

export function isValidShortcutId(value: unknown): value is string {
  return typeof value === 'string' && !FORBIDDEN.has(value) && SHORTCUT_ID_PATTERN.test(value)
}

export function detectShortcutPlatform(
  nav?: { readonly platform?: string; readonly userAgent?: string },
): ShortcutPlatform {
  const s = nav ?? (typeof navigator !== 'undefined' ? navigator : undefined)
  return s && /Mac|iPhone|iPad|iPod/i.test(`${s.platform ?? ''} ${s.userAgent ?? ''}`) ? 'mac' : 'other'
}

function normKey(raw: string, code?: string): string | undefined {
  const t = raw === ' ' ? ' ' : raw.trim()
  if (!t || BARE_MODS.has(t) || t === 'Escape' || t === 'Esc' || t === 'Backspace' || t === 'Delete') return undefined
  const aliased = KEY_ALIASES[t.toLowerCase()] ?? KEY_ALIASES[t]
  if (aliased) return aliased
  if (/^f([1-9]|1[0-2])$/iu.test(t)) return t.toUpperCase()
  if (/^[a-zA-Z]$/u.test(t)) return t.toUpperCase()
  if (/^[0-9]$/u.test(t) || PUNCT.has(t)) return t
  if (code) {
    const m = /^(?:Key([A-Z])|Digit([0-9])|(F(?:[1-9]|1[0-2])))$/u.exec(code)
    if (m) return m[1] ?? m[2] ?? m[3]
    return CODE_MAP[code]
  }
  return undefined
}

function validParsed(p: ParsedShortcutBinding): boolean {
  return p.mod || p.ctrl || p.alt ? true : p.shift ? SHIFT_OK.has(p.key) : BARE_OK.has(p.key)
}

function fmtCanonical(p: ParsedShortcutBinding): string {
  return `${p.mod ? 'Mod+' : ''}${p.ctrl ? 'Ctrl+' : ''}${p.alt ? 'Alt+' : ''}${p.shift ? 'Shift+' : ''}${p.key}`
}

export function parseShortcutBinding(raw: string): ParsedShortcutBinding | undefined {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64) return undefined
  const tokens = trimmed.split('+').map(s => s.trim()).filter(Boolean)
  if (tokens.length === 0 || tokens.length > 5) return undefined
  let mod = false
  let ctrl = false
  let alt = false
  let shift = false
  let key: string | undefined
  for (const tok of tokens) {
    const l = tok.toLowerCase()
    if (l === 'mod' || l === 'meta' || l === 'cmd' || l === 'command' || l === 'super' || tok === '⌘') mod = true
    else if (l === 'ctrl' || l === 'control' || tok === '⌃') ctrl = true
    else if (l === 'alt' || l === 'option' || l === 'opt' || tok === '⌥') alt = true
    else if (l === 'shift' || tok === '⇧') shift = true
    else {
      if (key !== undefined) return undefined
      key = normKey(tok)
      if (!key) return undefined
    }
  }
  if (!key) return undefined
  const parsed: ParsedShortcutBinding = { mod, ctrl, alt, shift, key }
  return validParsed(parsed) ? parsed : undefined
}

export function normalizeShortcutBinding(raw: unknown, fallback = ''): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const parsed = parseShortcutBinding(trimmed)
  return parsed ? fmtCanonical(parsed) : fallback
}

export function resolveDefaultShortcutBinding(
  defaultBinding: PlatformShortcutDefault,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string {
  const raw = typeof defaultBinding === 'string'
    ? defaultBinding
    : platform === 'mac' && defaultBinding.mac !== undefined
    ? defaultBinding.mac
    : defaultBinding.default
  return normalizeShortcutBinding(raw, '')
}

function isComposing(e: ShortcutKeyboardEventLike): boolean {
  return Boolean(e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229)
}

export function matchesShortcutEvent(
  event: ShortcutKeyboardEventLike,
  binding: string,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): boolean {
  if (isComposing(event)) return false
  const p = parseShortcutBinding(binding)
  if (!p) return false
  const meta = Boolean(event.metaKey)
  const ctrl = Boolean(event.ctrlKey)
  if (platform === 'mac' ? meta !== p.mod || ctrl !== p.ctrl : ctrl !== (p.mod || p.ctrl) || meta) return false
  if (Boolean(event.altKey) !== p.alt || Boolean(event.shiftKey) !== p.shift) return false
  return normKey(event.key, event.code) === p.key
}

export function normalizeShortcutFromEvent(
  event: ShortcutKeyboardEventLike,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string | undefined {
  if (isComposing(event)) return undefined
  const meta = Boolean(event.metaKey)
  const ctrl = Boolean(event.ctrlKey)
  const alt = Boolean(event.altKey)
  const shift = Boolean(event.shiftKey)
  if ((event.key === 'Backspace' || event.key === 'Delete') && !meta && !ctrl && !alt && !shift) return ''
  if (BARE_MODS.has(event.key) || event.key === 'Escape') return undefined
  const key = normKey(event.key, event.code)
  if (!key) return undefined
  const parsed: ParsedShortcutBinding = platform === 'mac'
    ? { mod: meta, ctrl, alt, shift, key }
    : { mod: ctrl || meta, ctrl: false, alt, shift, key }
  return validParsed(parsed) ? fmtCanonical(parsed) : undefined
}

export function formatShortcutTokens(
  binding: string,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): readonly string[] {
  const p = parseShortcutBinding(binding)
  if (!p) return []
  if (platform === 'mac') {
    const out: string[] = []
    if (p.mod) out.push('⌘')
    if (p.ctrl) out.push('⌃')
    if (p.alt) out.push('⌥')
    if (p.shift) out.push('⇧')
    out.push(MAC_SYM[p.key] ?? p.key)
    return out
  }
  const out: string[] = []
  if (p.mod || p.ctrl) out.push('Ctrl')
  if (p.alt) out.push('Alt')
  if (p.shift) out.push('Shift')
  out.push(OTHER_SYM[p.key] ?? p.key)
  return out
}

export function formatShortcutLabel(
  binding: string,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string {
  const tokens = formatShortcutTokens(binding, platform)
  return tokens.length === 0 ? '' : tokens.join(platform === 'mac' ? ' ' : ' + ')
}

export function buildShortcutSearchTokens(
  binding: string,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): readonly string[] {
  if (binding.trim() === '') return ['未设置', 'unset', 'empty']
  const p = parseShortcutBinding(binding)
  if (!p) return []
  const out = new Set<string>()
  const canonical = fmtCanonical(p)
  const label = formatShortcutLabel(canonical, platform)
  out.add(canonical.toLowerCase())
  if (label) out.add(label.toLowerCase())
  if (p.mod) {
    const aliases = platform === 'mac'
      ? ['mod', 'cmd', 'command', 'meta', 'super', '⌘']
      : ['mod', 'ctrl', 'control']
    for (const token of aliases) out.add(token)
  }
  if (p.ctrl) {
    for (const token of ['ctrl', 'control', '⌃']) out.add(token)
  }
  if (p.alt) {
    for (const token of ['alt', 'opt', 'option', '⌥']) out.add(token)
  }
  if (p.shift) {
    for (const token of ['shift', '⇧']) out.add(token)
  }
  if (p.key === 'Enter') {
    for (const token of ['enter', 'return', '↵', '回车']) out.add(token)
  } else if (p.key === 'Tab') {
    for (const token of ['tab', '⇥']) out.add(token)
  } else if (p.key === 'Space') {
    for (const token of ['space', '空格']) out.add(token)
  } else if (p.key === 'ArrowUp') {
    for (const token of ['arrowup', 'up', '↑']) out.add(token)
  } else if (p.key === 'ArrowDown') {
    for (const token of ['arrowdown', 'down', '↓']) out.add(token)
  } else if (p.key === 'ArrowLeft') {
    for (const token of ['arrowleft', 'left', '←']) out.add(token)
  } else if (p.key === 'ArrowRight') {
    for (const token of ['arrowright', 'right', '→']) out.add(token)
  } else {
    out.add(p.key.toLowerCase())
  }
  return [...out]
}

export function resolveLocalizedShortcutText(text: LocalizedShortcutText | undefined, locale: string): string {
  if (text === undefined) return ''
  if (typeof text === 'string') return text
  return locale.toLowerCase().startsWith('zh')
    ? text['zh-CN'] ?? text.default ?? text['en-US'] ?? ''
    : text['en-US'] ?? text.default ?? text['zh-CN'] ?? ''
}

export function findShortcutSceneConflicts(
  entries: readonly ShortcutConflictEntry[],
): Readonly<Record<string, readonly string[]>> {
  const buckets = new Map<string, string[]>()
  for (const e of entries) {
    const b = normalizeShortcutBinding(e.binding, '')
    if (!b) continue
    const k = `${e.pluginId}\u0000${e.sceneId}\u0000${b}`
    const list = buckets.get(k)
    if (list) list.push(e.id)
    else buckets.set(k, [e.id])
  }
  const out: Record<string, readonly string[]> = {}
  for (const ids of buckets.values()) {
    if (ids.length < 2) continue
    for (const id of ids) out[id] = ids.filter(other => other !== id)
  }
  return out
}
