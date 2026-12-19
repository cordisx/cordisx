import type { DocumentInstallationState } from './cdp-installation-bootstrap.js'
import {
  RENDERER_DISPOSE_EXPRESSION,
  restoreViteLoopbackPermission,
  VITE_DISPOSE_EXPRESSION,
  type ViteLoopbackPermissionCoordinator,
} from './cdp-installation-support.js'
import {
  CDP_REQUEST_TIMEOUT_MS,
  CdpConnectionClosedError,
  type CdpSession,
  type CdpTarget,
  evaluateRuntimeOperation,
} from './cdp-session.js'
import { ProductionGraphNetworkError } from './production-graph-network.js'

const TARGET_RETIREMENT_ERROR_PATTERN =
  /\b(?:net::)?ERR_ABORTED\b|Failed to fetch dynamically imported module|Importing a module script failed|\bFailed to fetch\b|Execution context was destroyed|Cannot find context|Inspected target navigated|Target closed|Session closed|was canceled by the renderer document lifecycle/iu

const DOCUMENT_CLEANUP_RETIREMENT_ERROR_PATTERN = /Target closed|Session closed|Execution context was destroyed/iu

/**
 * Only classify an installation error as target retirement when the target
 * actually retired AND the error reflects transport closure or renderer
 * lifecycle cancellation (never masking genuine plugin activation failures).
 */
function isTargetRetirementError(error: unknown): boolean {
  if (error instanceof CdpConnectionClosedError) return true
  if (error instanceof ProductionGraphNetworkError) {
    return error.failure.canceled && error.failure.errorText === 'net::ERR_ABORTED'
  }
  return error instanceof Error && TARGET_RETIREMENT_ERROR_PATTERN.test(error.message)
}

/** Published only after the retired document's Host resources and browser permission lease are released. */
export class CdpInstallationTargetRetiredError extends Error {
  constructor(readonly target: CdpTarget, cause: unknown) {
    super('CordisX native target retired during renderer installation', { cause })
    this.name = 'CdpInstallationTargetRetiredError'
  }
}

interface FailedInstallation {
  readonly error: unknown
  readonly session: CdpSession
  readonly target: CdpTarget
  readonly document: DocumentInstallationState
  readonly disposeHost: () => Promise<void>
  readonly nativeChannel?: { dispose(): Promise<void> }
  readonly viteDevelopment: boolean
  readonly loopbackModules: boolean
  readonly permission?: { readonly name: string; readonly origin: string }
  readonly permissions?: ViteLoopbackPermissionCoordinator
  readonly timeoutMs: number
  readonly confirmRetirement?: () => Promise<void>
}

/** Renderer retirement removes document authority, but cannot remove browser-scoped permission grants. */
export async function failInstallation(input: FailedInstallation): Promise<never> {
  const { session, document, error } = input
  const confirmRetirement = async (): Promise<void> => {
    if (session.isTargetClosed() || input.confirmRetirement === undefined) return
    await input.confirmRetirement().catch(() => undefined)
  }
  // Always confirm retirement on installation failure — Chromium can reject an
  // in-flight ESM import with TypeError / net::ERR_ABORTED milliseconds before
  // or concurrently with Target.targetDestroyed and socket closure.
  await confirmRetirement()
  const strict = input.loopbackModules && !input.viteDevelopment
  const failures: unknown[] = []
  const attempt = async (operation: Promise<unknown>, hostResource = false): Promise<boolean> => {
    try {
      await operation
      return true
    } catch (failure) {
      if (strict || hostResource) failures.push(failure)
      return false
    }
  }
  const disposeDocumentBridge = async (dispose: () => Promise<void>): Promise<boolean> => {
    try {
      await dispose()
      return true
    } catch (failure) {
      if (failure instanceof CdpConnectionClosedError || session.isClosed()) {
        await confirmRetirement()
        if (session.isTargetClosed()) {
          return await attempt(dispose(), true)
        }
      }
      failures.push(failure)
      return false
    }
  }
  const documentOperation = async (operation: () => Promise<unknown>): Promise<boolean> => {
    if (!session.isTargetClosed() && session.isClosed()) await confirmRetirement()
    if (session.isTargetClosed()) return true
    try {
      await operation()
      return true
    } catch (failure) {
      if (
        failure instanceof CdpConnectionClosedError
        || session.isClosed()
        || (failure instanceof Error && DOCUMENT_CLEANUP_RETIREMENT_ERROR_PATTERN.test(failure.message))
      ) {
        await confirmRetirement()
      }
      if (session.isTargetClosed()) return true
      if (strict) failures.push(failure)
      return false
    }
  }
  try {
    await attempt(input.disposeHost(), true)
    if (input.nativeChannel !== undefined) await disposeDocumentBridge(() => input.nativeChannel!.dispose())
    if (document.nativeInterception !== undefined) {
      await disposeDocumentBridge(() => document.nativeInterception!.dispose())
    }
    const scriptRemoved = document.identifier === undefined
      || await documentOperation(async () =>
        await session.send('Page.removeScriptToEvaluateOnNewDocument', {
          identifier: document.identifier,
        })
      )
    if (input.viteDevelopment) {
      await documentOperation(async () =>
        await session.send('Runtime.evaluate', {
          expression: VITE_DISPOSE_EXPRESSION,
          awaitPromise: true,
          allowUnsafeEvalBlockedByCSP: true,
        })
      )
    } else if (input.loopbackModules) {
      await documentOperation(async () =>
        await evaluateRuntimeOperation(session, RENDERER_DISPOSE_EXPRESSION, input.timeoutMs)
      )
    }
    const cspRestored = !input.loopbackModules
      || await documentOperation(async () =>
        await session.send('Page.setBypassCSP', { enabled: false }, CDP_REQUEST_TIMEOUT_MS)
      )
    await attempt(
      input.permissions === undefined
        ? restoreViteLoopbackPermission(session, input.permission)
        : input.permissions.release(session, input.permission),
      true,
    )
    if (
      input.loopbackModules && !input.viteDevelopment && document.loopbackReloadStarted
      && scriptRemoved && cspRestored && !session.isTargetClosed()
    ) await documentOperation(async () => await session.send('Page.reload', {}, input.timeoutMs))
    // Re-check before session.close() in case the target closed while cleanup ran.
    if (!session.isTargetClosed() && session.isClosed()) await confirmRetirement()
  } finally {
    session.close()
  }
  if (failures.length > 0) {
    throw new AggregateError(
      [error, ...failures],
      `CordisX production renderer installation failed and cleanup was incomplete: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
  if (session.isTargetClosed() && isTargetRetirementError(error)) {
    throw new CdpInstallationTargetRetiredError(input.target, error)
  }
  throw error
}
