import type { BrowserLightInteractAction, BrowserVisualEffectEmitter } from './types.js'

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
    case 'hover':
      emitVisualEffect({ ...base, action: 'move', x: action.x, y: action.y })
      break
    case 'scroll':
      emitVisualEffect({
        ...base,
        action: 'scroll',
        x: action.x,
        y: action.y,
        deltaX: action.deltaX,
        deltaY: action.deltaY,
      })
      break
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
