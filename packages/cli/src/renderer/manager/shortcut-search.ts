import {
  formatShortcutLabel,
  parseShortcutBinding,
  parseShortcutBindings,
  type ShortcutPlatform,
} from '../../shortcuts.js'

/** Build searchable alias tokens (platform modifiers, symbols, Chinese/English names) for single or multi-binding shortcuts. */
export function buildShortcutSearchTokens(
  binding: string,
  platform: ShortcutPlatform = 'other',
): readonly string[] {
  if (binding.trim() === '') return ['未设置', 'unset', 'empty']
  const chords = parseShortcutBindings(binding)
  if (chords.length === 0) return []
  const out = new Set<string>()
  out.add(binding.trim().toLowerCase())
  const fullLabel = formatShortcutLabel(binding, platform)
  if (fullLabel) out.add(fullLabel.toLowerCase())
  for (const chord of chords) {
    const p = parseShortcutBinding(chord)
    if (!p) continue
    out.add(chord.toLowerCase())
    const label = formatShortcutLabel(chord, platform)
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
  }
  return [...out]
}
