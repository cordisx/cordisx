/**
 * Shared IME composition keyboard-event detection and per-input state guard.
 *
 * Covers standard `isComposing`, legacy `keyCode === 229`, `key === 'Process'`,
 * active `compositionstart`..`compositionend` sessions whose confirming `Enter`
 * arrives with `isComposing: false`, and macOS WebKit/Chromium ordering where
 * `compositionend` fires immediately before the confirming `keydown(Enter)`.
 */

export const IME_COMPOSING_KEYDOWN_SYMBOL = Symbol.for('cordisx.ime.composingKeyDown')
export const IME_POST_COMPOSITION_CONFIRM_SYMBOL = Symbol.for('cordisx.ime.postCompositionEndConfirm')
export const DEFAULT_POST_COMPOSITION_END_ENTER_GRACE_MS = 100

export interface ImeKeyboardEventLike {
  readonly key?: string
  readonly code?: string
  readonly keyCode?: number
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly isComposing?: boolean
  readonly nativeEvent?: {
    readonly key?: string
    readonly code?: string
    readonly keyCode?: number
    readonly isComposing?: boolean
  }
}

export interface ImeCompositionGuardOptions {
  readonly graceMs?: number
  readonly now?: () => number
}

export interface ImeCompositionGuard {
  readonly isComposing: () => boolean
  readonly onCompositionStart: (event?: object) => void
  readonly onCompositionUpdate: (event?: object) => void
  readonly onCompositionEnd: (event?: object) => void
  readonly onKeyDown: (event: ImeKeyboardEventLike) => boolean
  readonly onKeyUp: (event: Pick<ImeKeyboardEventLike, 'key' | 'code'>) => void
  readonly onPointerDown: () => void
  readonly reset: () => void
}

function readSymbolFlag(target: unknown, symbol: symbol): boolean {
  if (target === null || target === undefined || typeof target !== 'object') return false
  return Reflect.get(target, symbol) === true
}

function isEnterKey(event: ImeKeyboardEventLike): boolean {
  const key = event.key ?? event.nativeEvent?.key
  const code = event.code ?? event.nativeEvent?.code
  const keyCode = event.keyCode ?? event.nativeEvent?.keyCode
  return key === 'Enter' || code === 'Enter' || code === 'NumpadEnter' || keyCode === 13
}

function isCandidateCommitReleaseKey(event: Pick<ImeKeyboardEventLike, 'key' | 'code'>): boolean {
  const key = event.key ?? ''
  const code = event.code ?? ''
  return key === 'Enter'
    || key === ' '
    || key === 'Escape'
    || /^[0-9]$/u.test(key)
    || code === 'Enter'
    || code === 'NumpadEnter'
    || code === 'Space'
    || code === 'Escape'
    || /^Digit[0-9]$/u.test(code)
}

export function isImeComposingKeyboardEvent(event: ImeKeyboardEventLike): boolean {
  return Boolean(
    event.isComposing
      || event.nativeEvent?.isComposing
      || event.keyCode === 229
      || event.nativeEvent?.keyCode === 229
      || event.key === 'Process'
      || event.nativeEvent?.key === 'Process'
      || readSymbolFlag(event, IME_COMPOSING_KEYDOWN_SYMBOL)
      || readSymbolFlag(event.nativeEvent, IME_COMPOSING_KEYDOWN_SYMBOL),
  )
}

export function isPostCompositionEndConfirmKeyDown(event: unknown): boolean {
  if (readSymbolFlag(event, IME_POST_COMPOSITION_CONFIRM_SYMBOL)) return true
  if (event !== null && event !== undefined && typeof event === 'object') {
    return readSymbolFlag(Reflect.get(event, 'nativeEvent'), IME_POST_COMPOSITION_CONFIRM_SYMBOL)
  }
  return false
}

export function markImeComposingKeyboardEvent(
  event: object,
  options?: { readonly postCompositionEnd?: boolean; readonly overrideIsComposing?: boolean },
): void {
  try {
    Reflect.set(event, IME_COMPOSING_KEYDOWN_SYMBOL, true)
    if (options?.postCompositionEnd === true) {
      Reflect.set(event, IME_POST_COMPOSITION_CONFIRM_SYMBOL, true)
    }
    if (options?.overrideIsComposing !== false) {
      Object.defineProperty(event, 'isComposing', { value: true, configurable: true })
    }
  } catch { /* Frozen or host-exotic event objects remain safely guarded via state. */ }
}

function hasMismatchedEventType(event: object | undefined, expectedType: string): boolean {
  if (event === undefined) return false
  const eventType = Reflect.get(event, 'type')
  return typeof eventType === 'string' && eventType !== expectedType
}

export function createImeCompositionGuard(options?: ImeCompositionGuardOptions): ImeCompositionGuard {
  const graceMs = options?.graceMs ?? DEFAULT_POST_COMPOSITION_END_ENTER_GRACE_MS
  const now = options?.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))

  let composing = false
  let sawEnterDuringComposition = false
  let postCompositionEndGuardUntil = 0
  let guardedConfirmEvent: object | null = null
  let lastCompositionStartEvent: object | null = null
  let lastCompositionUpdateEvent: object | null = null
  let lastCompositionEndEvent: object | null = null

  return {
    isComposing: () => composing,
    onCompositionStart(event?: object) {
      if (hasMismatchedEventType(event, 'compositionstart')) return
      if (event !== undefined && event === lastCompositionStartEvent) return
      lastCompositionStartEvent = event ?? null
      lastCompositionUpdateEvent = null
      lastCompositionEndEvent = null
      composing = true
      sawEnterDuringComposition = false
      postCompositionEndGuardUntil = 0
      guardedConfirmEvent = null
    },
    onCompositionUpdate(event?: object) {
      if (hasMismatchedEventType(event, 'compositionupdate')) return
      if (event !== undefined && event === lastCompositionUpdateEvent) return
      lastCompositionUpdateEvent = event ?? null
      composing = true
      sawEnterDuringComposition = false
      postCompositionEndGuardUntil = 0
    },
    onCompositionEnd(event?: object) {
      if (hasMismatchedEventType(event, 'compositionend')) return
      if (event !== undefined && event === lastCompositionEndEvent) return
      lastCompositionEndEvent = event ?? null
      composing = false
      guardedConfirmEvent = null
      postCompositionEndGuardUntil = !sawEnterDuringComposition ? now() + graceMs : 0
      sawEnterDuringComposition = false
    },
    onKeyDown(event: ImeKeyboardEventLike): boolean {
      const identity: object = event.nativeEvent ?? event
      if (guardedConfirmEvent !== null && identity === guardedConfirmEvent) return true

      const nativeComposing = isImeComposingKeyboardEvent(event)
      if (composing || nativeComposing) {
        if (composing && isEnterKey(event)) {
          sawEnterDuringComposition = true
        } else if (!composing && postCompositionEndGuardUntil > 0 && isEnterKey(event)) {
          guardedConfirmEvent = identity
          postCompositionEndGuardUntil = 0
        }
        markImeComposingKeyboardEvent(identity, {
          postCompositionEnd: isPostCompositionEndConfirmKeyDown(event),
          overrideIsComposing: !nativeComposing,
        })
        if (event !== identity) {
          markImeComposingKeyboardEvent(event, {
            postCompositionEnd: isPostCompositionEndConfirmKeyDown(event),
            overrideIsComposing: false,
          })
        }
        return true
      }

      if (postCompositionEndGuardUntil > 0) {
        const withinGrace = now() <= postCompositionEndGuardUntil
        postCompositionEndGuardUntil = 0
        if (withinGrace && isEnterKey(event) && !event.ctrlKey && !event.metaKey && !event.altKey) {
          guardedConfirmEvent = identity
          markImeComposingKeyboardEvent(identity, { postCompositionEnd: true, overrideIsComposing: true })
          if (event !== identity) {
            markImeComposingKeyboardEvent(event, { postCompositionEnd: true, overrideIsComposing: false })
          }
          return true
        }
      }

      return false
    },
    onKeyUp(event: Pick<ImeKeyboardEventLike, 'key' | 'code'>) {
      if (!composing && postCompositionEndGuardUntil > 0 && isCandidateCommitReleaseKey(event)) {
        postCompositionEndGuardUntil = 0
      }
    },
    onPointerDown() {
      postCompositionEndGuardUntil = 0
    },
    reset() {
      composing = false
      sawEnterDuringComposition = false
      postCompositionEndGuardUntil = 0
      guardedConfirmEvent = null
      lastCompositionStartEvent = null
      lastCompositionUpdateEvent = null
      lastCompositionEndEvent = null
    },
  }
}
