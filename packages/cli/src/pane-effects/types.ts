export type PaneVisualEffectPaneType = 'browser-cdp' | 'desktop-cua' | 'mobile-adb' | (string & {})

export type PaneVisualEffectActor = 'ai' | 'user'

export type PaneVisualEffectAction =
  | 'move'
  | 'click'
  | 'double-click'
  | 'right-click'
  | 'scroll'
  | 'drag'
  | 'swipe'
  | 'type'
  | 'key'
  | 'highlight'

export interface PaneVisualEffectBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface PaneVisualEffectEvent {
  readonly id: string
  readonly ts: number
  readonly nodeId?: string | undefined
  readonly paneType: PaneVisualEffectPaneType
  readonly targetKey?: string | undefined
  readonly actor: PaneVisualEffectActor
  readonly action: PaneVisualEffectAction
  readonly x?: number | undefined
  readonly y?: number | undefined
  readonly endX?: number | undefined
  readonly endY?: number | undefined
  readonly viewportWidth?: number | undefined
  readonly viewportHeight?: number | undefined
  readonly deltaX?: number | undefined
  readonly deltaY?: number | undefined
  readonly box?: PaneVisualEffectBox | undefined
  readonly label?: string | undefined
}

export interface PaneVisualEffectInput {
  readonly id?: string | undefined
  readonly ts?: number | undefined
  readonly nodeId?: string | undefined
  readonly paneType: PaneVisualEffectPaneType
  readonly targetKey?: string | undefined
  readonly actor: PaneVisualEffectActor
  readonly action: PaneVisualEffectAction
  readonly x?: number | undefined
  readonly y?: number | undefined
  readonly endX?: number | undefined
  readonly endY?: number | undefined
  readonly viewportWidth?: number | undefined
  readonly viewportHeight?: number | undefined
  readonly deltaX?: number | undefined
  readonly deltaY?: number | undefined
  readonly box?: PaneVisualEffectBox | undefined
  readonly label?: string | undefined
  /** Optional typed character length used to synthesize a masked label without ever carrying raw text. */
  readonly textLength?: number | undefined
}

export interface PaneVisualEffectFilter {
  readonly nodeId?: string | undefined
  readonly paneType?: string | undefined
  readonly targetKey?: string | undefined
}

export const PANE_VISUAL_EFFECT_ACTIONS: ReadonlySet<PaneVisualEffectAction> = new Set([
  'move',
  'click',
  'double-click',
  'right-click',
  'scroll',
  'drag',
  'swipe',
  'type',
  'key',
  'highlight',
])

export const PANE_VISUAL_EFFECT_ACTORS: ReadonlySet<PaneVisualEffectActor> = new Set([
  'ai',
  'user',
])

export const PANE_EFFECTS_STREAM_PATH = '/api/pane-effects/stream' as const
export const PANE_EFFECTS_EMIT_PATH = '/api/pane-effects/emit' as const

const MAX_LABEL_LENGTH = 64
const MAX_ID_LENGTH = 96
const MAX_KEY_LENGTH = 160

const MASKED_TYPE_LABEL_RE =
  /^(?:(?:CUA|CDP|ADB|AI|用户|User)\s*·\s*)?(?:(?:输入|设置|Typed|Set)\s+\d+\s*(?:字|chars?)|输入文本|设置值|Typed text|Set value)$/u

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk|ak|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|AIza)[-_A-Za-z0-9]{8,}\b/gu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/giu,
  /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth(?:orization)?)\s*[:=]\s*\S+/giu,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/gu,
]

export function isValidPaneVisualEffectAction(value: unknown): value is PaneVisualEffectAction {
  return typeof value === 'string' && PANE_VISUAL_EFFECT_ACTIONS.has(value as PaneVisualEffectAction)
}

export function isValidPaneVisualEffectActor(value: unknown): value is PaneVisualEffectActor {
  return typeof value === 'string' && PANE_VISUAL_EFFECT_ACTORS.has(value as PaneVisualEffectActor)
}

export function formatMaskedTypeLabel(charLength: number | undefined, prefix?: string): string {
  const count = typeof charLength === 'number' && Number.isFinite(charLength) && charLength > 0
    ? Math.min(99_999, Math.round(charLength))
    : undefined
  const core = count !== undefined ? `输入 ${count} 字` : '输入文本'
  return prefix ? `${prefix} · ${core}` : core
}

const KEY_DISPLAY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  cmd: '⌘',
  command: '⌘',
  meta: '⌘',
  super: '⌘',
  ctrl: '⌃',
  control: '⌃',
  alt: '⌥',
  option: '⌥',
  shift: '⇧',
  return: 'Enter',
  enter: 'Enter',
  escape: 'Esc',
  esc: 'Esc',
  backspace: '⌫',
  delete: 'Del',
  tab: 'Tab',
  space: 'Space',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
})

export function formatKeyComboLabel(keys: readonly string[], prefix?: string): string {
  const formatted = keys
    .map(raw => raw.trim())
    .filter(Boolean)
    .slice(0, 6)
    .map(token => {
      const lower = token.toLowerCase()
      const alias = KEY_DISPLAY_ALIASES[lower]
      if (alias) return alias
      return token.length === 1 ? token.toUpperCase() : token.slice(0, 16)
    })
  const core = formatted.length > 0 ? formatted.join('+') : 'Key'
  return prefix ? `${prefix} · ${core}` : core
}

/**
 * Strictly sanitize visual effect labels so passwords, API keys, JWTs, or raw typed text
 * can never be surfaced in floating badges or SSE streams.
 */
export function sanitizePaneEffectLabel(
  action: PaneVisualEffectAction,
  label: string | undefined,
  textLength?: number,
): string | undefined {
  if (action === 'type') {
    if (typeof textLength === 'number' && Number.isFinite(textLength)) {
      return formatMaskedTypeLabel(textLength)
    }
    const trimmed = label?.replace(/[\r\n\t\u0000-\u001f\u007f]+/gu, ' ').trim()
    if (trimmed && MASKED_TYPE_LABEL_RE.test(trimmed)) {
      return trimmed.slice(0, MAX_LABEL_LENGTH)
    }
    return formatMaskedTypeLabel(undefined)
  }

  if (typeof label !== 'string') return undefined
  let cleaned = label.replace(/[\r\n\t\u0000-\u001f\u007f]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim()
  if (!cleaned) return undefined

  for (const pattern of SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[redacted]')
  }

  if (cleaned.length > MAX_LABEL_LENGTH) {
    cleaned = `${cleaned.slice(0, MAX_LABEL_LENGTH - 1)}…`
  }
  return cleaned
}

export function sanitizeFiniteCoordinate(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.round(value * 100) / 100
}

export function sanitizePositiveDimension(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.round(value * 100) / 100
}

export function sanitizePaneEffectBox(value: unknown): PaneVisualEffectBox | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const x = sanitizeFiniteCoordinate(raw.x)
  const y = sanitizeFiniteCoordinate(raw.y)
  const width = sanitizePositiveDimension(raw.width)
  const height = sanitizePositiveDimension(raw.height)
  if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined
  return { x, y, width, height }
}

export function sanitizeBoundedString(value: unknown, maxLen = MAX_KEY_LENGTH): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.replace(/[\r\n\u0000-\u001f\u007f]+/gu, '').trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, maxLen)
}

export function sanitizeEffectId(value: unknown): string | undefined {
  const cleaned = sanitizeBoundedString(value, MAX_ID_LENGTH)
  if (!cleaned || !/^[A-Za-z0-9._:-]+$/u.test(cleaned)) return undefined
  return cleaned
}
