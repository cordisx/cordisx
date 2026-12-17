import type {
  BrowserInspectResult,
  BrowserLightInteractAction,
  BrowserScreenshotResult,
  CdpTargetInfo,
  PublicBrowserSessionSummary,
  ViewportBox,
} from './types.js'
import type { BrowserCdpActionContext } from './session-service.js'
import type { BrowserPolicyLike } from './rbac.js'

export interface MeshActionExecutorTarget {
  listSessions(): readonly PublicBrowserSessionSummary[]
  getFirstSessionId(): string | undefined
  startSession(input: {
    readonly accountId: string
    readonly policy: BrowserPolicyLike
    readonly profileId?: string | undefined
    readonly discoveredEndpointId?: string | undefined
  }): Promise<PublicBrowserSessionSummary>
  listTargets(sessionId: string): Promise<readonly CdpTargetInfo[]>
  activateTarget(sessionId: string, targetId: string): Promise<readonly CdpTargetInfo[]>
  createTarget(sessionId: string, url?: string): Promise<readonly CdpTargetInfo[]>
  closeTarget(sessionId: string, targetId: string): Promise<readonly CdpTargetInfo[]>
  inspect(
    sessionId: string,
    input: {
      readonly x: number
      readonly y: number
      readonly targetId?: string | undefined
      readonly actor?: 'ai' | 'user' | undefined
    },
  ): Promise<BrowserInspectResult>
  screenshot(
    sessionId: string,
    input?: {
      readonly box?: ViewportBox | undefined
      readonly format?: 'jpeg' | 'png' | 'webp' | undefined
      readonly targetId?: string | undefined
    },
  ): Promise<BrowserScreenshotResult>
  navigate(
    sessionId: string,
    input: {
      readonly action: 'goto' | 'back' | 'forward' | 'reload'
      readonly url?: string | undefined
      readonly targetId?: string | undefined
    },
  ): Promise<{ readonly ok: true; readonly activeUrl?: string | undefined }>
  interact(
    sessionId: string,
    action: BrowserLightInteractAction,
    targetId?: string,
    context?: BrowserCdpActionContext,
  ): Promise<void>
  stopSession(sessionId: string): Promise<boolean>
}

const ALLOWED_PRESS_KEYS = new Set([
  'Enter',
  'Escape',
  'Tab',
  'Backspace',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
])

function makeMeshError(code: string, message: string, status = 400): Error & { code: string; status: number } {
  const err = new Error(message) as Error & { code: string; status: number }
  err.code = code
  err.status = status
  return err
}

export async function dispatchBrowserCdpMeshAction(
  service: MeshActionExecutorTarget,
  action: string,
  params: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  if (action === 'list-sessions') {
    return { sessions: service.listSessions() }
  }
  if (action === 'launch-session') {
    const profileId = typeof params.profileId === 'string' && params.profileId.trim()
      ? params.profileId.trim()
      : undefined
    const discoveredEndpointId = typeof params.discoveredEndpointId === 'string'
        && params.discoveredEndpointId.trim()
      ? params.discoveredEndpointId.trim()
      : undefined
    const session = await service.startSession({
      accountId: typeof params.accountId === 'string' && params.accountId.trim()
        ? params.accountId.trim()
        : 'mesh-remote',
      policy: { isAdmin: true, can: () => true },
      profileId,
      discoveredEndpointId,
    })
    return { session }
  }

  const sessionId = typeof params.sessionId === 'string'
    ? params.sessionId
    : service.getFirstSessionId()
  if (!sessionId) {
    throw makeMeshError('SESSION_NOT_FOUND', 'No active browser session for Mesh capability call.', 404)
  }
  const targetId = typeof params.targetId === 'string' ? params.targetId : undefined

  switch (action) {
    case 'list-targets':
      return { targets: await service.listTargets(sessionId) }
    case 'activate-target':
      if (!targetId) throw makeMeshError('TARGET_ID_REQUIRED', 'targetId is required for activate-target.', 400)
      return { targets: await service.activateTarget(sessionId, targetId) }
    case 'create-target':
      return {
        targets: await service.createTarget(sessionId, typeof params.url === 'string' ? params.url : 'about:blank'),
      }
    case 'close-target':
      if (!targetId) throw makeMeshError('TARGET_ID_REQUIRED', 'targetId is required for close-target.', 400)
      return { targets: await service.closeTarget(sessionId, targetId) }
    case 'inspect-point':
      return await service.inspect(sessionId, {
        x: Number(params.x ?? 0),
        y: Number(params.y ?? 0),
        targetId,
        actor: 'ai',
      })
    case 'screenshot':
      return await service.screenshot(sessionId, {
        box: params.box as ViewportBox | undefined,
        format: params.format === 'jpeg' || params.format === 'webp' ? params.format : 'png',
        targetId,
      })
    case 'navigate':
      return await service.navigate(sessionId, {
        action: 'goto',
        url: String(params.url ?? ''),
        targetId,
      })
    case 'go-back':
      return await service.navigate(sessionId, { action: 'back', targetId })
    case 'go-forward':
      return await service.navigate(sessionId, { action: 'forward', targetId })
    case 'reload':
      return await service.navigate(sessionId, { action: 'reload', targetId })
    case 'click':
      await service.interact(
        sessionId,
        {
          kind: 'click',
          x: Number(params.x ?? 0),
          y: Number(params.y ?? 0),
          button: params.button === 'right' || params.button === 'middle' ? params.button : 'left',
          clickCount: typeof params.clickCount === 'number' ? params.clickCount : 1,
        },
        targetId,
        { actor: 'ai' },
      )
      return { ok: true }
    case 'hover':
      await service.interact(
        sessionId,
        { kind: 'hover', x: Number(params.x ?? 0), y: Number(params.y ?? 0) },
        targetId,
        { actor: 'ai' },
      )
      return { ok: true }
    case 'scroll':
      await service.interact(
        sessionId,
        {
          kind: 'scroll',
          x: Number(params.x ?? 0),
          y: Number(params.y ?? 0),
          deltaX: Number(params.deltaX ?? 0),
          deltaY: Number(params.deltaY ?? 0),
        },
        targetId,
        { actor: 'ai' },
      )
      return { ok: true }
    case 'press-key': {
      const key = typeof params.key === 'string' ? params.key : ''
      if (!ALLOWED_PRESS_KEYS.has(key)) {
        throw makeMeshError('INVALID_KEY', `Unsupported press-key value "${key}".`, 400)
      }
      await service.interact(
        sessionId,
        { kind: 'pressKey', key: key as Extract<BrowserLightInteractAction, { kind: 'pressKey' }>['key'] },
        targetId,
        { actor: 'ai' },
      )
      return { ok: true }
    }
    case 'insert-text':
      await service.interact(sessionId, { kind: 'insertText', text: String(params.text ?? '') }, targetId, {
        actor: 'ai',
      })
      return { ok: true }
    case 'stop-session':
      return { stopped: await service.stopSession(sessionId) }
    default:
      throw makeMeshError('UNKNOWN_MESH_ACTION', `Unsupported browser-cdp Mesh action "${action}".`, 400)
  }
}
