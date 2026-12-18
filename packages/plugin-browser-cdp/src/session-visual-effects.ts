import type { BrowserLightInteractAction, BrowserVisualEffectEmitter } from './types.js'

/**
 * Emit visual overlay cues strictly for AI/agent-driven discrete actions (click, pressKey, insertText).
 * Never emit noisy overlay animations for manual user interactions, scroll/wheel, or hover/move events.
 */
export function emitBrowserInteractionVisualEffect(
  emitVisualEffect: BrowserVisualEffectEmitter,
  session: {
    readonly sessionId: string
    readonly targetNodeId?: string | undefined
    readonly viewportWidth?: number | undefined
    readonly viewportHeight?: number | undefined
  },
  action: BrowserLightInteractAction,
  actor: 'ai' | 'user',
): void {
  if (actor !== 'ai') return
  if (
    action.kind === 'scroll'
    || action.kind === 'hover'
    || action.kind === 'mouseDown'
    || action.kind === 'mouseUp'
  ) {
    return
  }

  const base = {
    ...(session.targetNodeId ? { nodeId: session.targetNodeId } : {}),
    paneType: 'browser-cdp' as const,
    targetKey: session.sessionId,
    actor,
    ...(session.viewportWidth ? { viewportWidth: session.viewportWidth } : {}),
    ...(session.viewportHeight ? { viewportHeight: session.viewportHeight } : {}),
  }

  switch (action.kind) {
    case 'click': {
      const mapped = (action.clickCount ?? 1) >= 2
        ? 'double-click'
        : action.button === 'right'
        ? 'right-click'
        : 'click'
      emitVisualEffect({ ...base, action: mapped, x: action.x, y: action.y })
      break
    }
    case 'pressKey':
      emitVisualEffect({
        ...base,
        action: 'key',
        label: action.key,
      })
      break
    case 'insertText': {
      const len = action.text.length
      emitVisualEffect({
        ...base,
        action: 'type',
        textLength: len,
        label: `输入 ${len} 字`,
      })
      break
    }
  }
}
