import type { CordisXPlatformResult } from '../contracts.js'
import { SessionExecutionNotDispatched } from '../launcher/headless-session-policy-fence.js'
import type { CodexAppServerRpc } from './codex-app-server.js'
import {
  classifyCodexPreDispatchRpcError,
  isLegacyExcludeTurnsRejection,
  recoverZeroTurnResumeFailure,
} from './codex-rpc-error-classification.js'
import { JsonLineRpcError } from './json-line-rpc.js'
import { prepareCreationSettings } from './local-creation-settings.js'
import type { LocalExecutionPolicy } from './local-execution-policy.js'
import type { SessionSpeedObservations } from './local-fast-mode.js'
import { failure } from './local-provider-diagnostic.js'
import type { SessionMcpPolicies } from './local-session-mcp-policy.js'
import type { AppServerThread } from './local-session-summary.js'
import type { SessionModelIndex } from './session-model-index.js'

const THREAD_NOT_LOADED_CAMEL_PATTERN = /\bthread\b.{0,80}\bnot\s*loaded\b/iu

export type ThreadControlRpcResponse = {
  readonly thread?: unknown
  readonly model?: unknown
  readonly modelProvider?: unknown
  readonly serviceTier?: unknown
}

/**
 * Returns true only for deterministic pre-dispatch RPC rejections indicating
 * that the target Codex thread is not loaded in the live runtime. Ambiguous
 * errors, timeouts, locks, and unmaterialized errors return false.
 */
export function isThreadNotLoadedPreDispatchError(error: unknown): boolean {
  const rpcError = error instanceof SessionExecutionNotDispatched && error.cause !== undefined
    ? error.cause
    : error
  if (classifyCodexPreDispatchRpcError(rpcError)?.kind === 'thread-not-found') return true
  return rpcError instanceof JsonLineRpcError
    && (rpcError.rpcCode === -32600 || rpcError.rpcCode === -32602 || rpcError.rpcCode === -32000)
    && THREAD_NOT_LOADED_CAMEL_PATTERN.test(rpcError.message)
}

export async function requestThreadControlWithExcludeTurns(
  request: (params: Record<string, unknown>) => Promise<ThreadControlRpcResponse>,
  baseParams: Record<string, unknown>,
  options: {
    readonly withExcludeTurns: boolean
    readonly recoverZeroTurn?: (error: unknown) => Promise<ThreadControlRpcResponse | undefined>
  },
): Promise<ThreadControlRpcResponse> {
  return await request(options.withExcludeTurns ? { ...baseParams, excludeTurns: true } : baseParams)
    .catch(async error => {
      if (options.withExcludeTurns && isLegacyExcludeTurnsRejection(error)) {
        return await request(baseParams)
      }
      const recovered = options.recoverZeroTurn ? await options.recoverZeroTurn(error) : undefined
      if (recovered) return recovered
      throw error
    })
}

export interface ThreadControlContext {
  readonly rpc: CodexAppServerRpc
  readonly mcpPolicies: SessionMcpPolicies
  readonly executionPolicy: LocalExecutionPolicy
  readonly speed: SessionSpeedObservations
  readonly modelIndex: SessionModelIndex
  readonly sourceProviderId: string
  readonly publicModelId: (sourceModelId: string) => string
}

export async function executeThreadControl(
  ctx: ThreadControlContext,
  input: {
    readonly method: 'thread/resume' | 'thread/fork' | 'thread/unarchive'
    readonly threadId: string
    readonly policy: Awaited<ReturnType<SessionMcpPolicies['read']>>
    readonly config?: Record<string, string | boolean | string[]>
    readonly recordExecutionPolicy: boolean
    readonly recoverZeroTurn: boolean
    readonly beforeEffect?: () => boolean
  },
): Promise<
  { readonly kind: 'ok'; readonly thread: AppServerThread } | {
    readonly kind: 'failed'
    readonly result: CordisXPlatformResult<never>
  }
> {
  const policyRevision = ctx.executionPolicy.revision()
  const priorSpeed = ctx.speed.revision()
  const withExcludeTurns = input.method === 'thread/resume' || input.method === 'thread/fork'
  const baseParams = { threadId: input.threadId, ...(input.config ? { config: input.config } : {}) }
  const response = await requestThreadControlWithExcludeTurns(
    params => ctx.rpc.request<ThreadControlRpcResponse>(input.method, params, undefined, input.beforeEffect),
    baseParams,
    {
      withExcludeTurns,
      ...(input.recoverZeroTurn
        ? { recoverZeroTurn: err => recoverZeroTurnResumeFailure(ctx.rpc, input.threadId, err) }
        : {}),
    },
  )
  const thread = response.thread as AppServerThread
  const id = typeof thread?.id === 'string' && thread.id.length > 0 ? thread.id : undefined
  if (id === undefined) throw new Error('invalid thread control response')
  if (input.recordExecutionPolicy) ctx.executionPolicy.response(response, policyRevision)
  if (input.policy && (id !== input.threadId || !await ctx.mcpPolicies.enforced(ctx.rpc, id, input.policy))) {
    return {
      kind: 'failed',
      result: failure('adapter-read-only', 'The resumed session tool restrictions could not be confirmed'),
    }
  }
  if (
    (ctx.rpc.providerBoundModelCatalog || ctx.rpc.nativeFastModels) && ctx.rpc.subscribeNotifications
    && thread.modelProvider === ctx.sourceProviderId
  ) {
    ctx.speed.remember(id, response, priorSpeed)
  }
  if (typeof response.model === 'string' && response.model.length > 0) {
    await ctx.modelIndex.set(id, ctx.publicModelId(response.model))
  }
  return { kind: 'ok', thread }
}

export async function resumeCodexThreadForSubmit(
  ctx: ThreadControlContext,
  threadId: string,
  policy: Awaited<ReturnType<SessionMcpPolicies['read']>>,
  beforeEffect?: () => boolean,
): Promise<CordisXPlatformResult<never> | undefined> {
  let config: Record<string, string | boolean | string[]> | undefined
  if (policy) {
    const settings = await prepareCreationSettings(ctx.rpc, policy.settings, '', policy.cwd)
    if (!settings) return failure('adapter-read-only', 'The session tool policy is unavailable')
    config = settings.config
  }
  const resumed = await executeThreadControl(ctx, {
    method: 'thread/resume',
    threadId,
    policy,
    ...(config ? { config } : {}),
    recordExecutionPolicy: true,
    recoverZeroTurn: !policy,
    ...(beforeEffect ? { beforeEffect } : {}),
  })
  return resumed.kind === 'failed' ? resumed.result : undefined
}

export async function submitTurnWithAutoResume<T>(input: {
  readonly startTurn: () => Promise<T>
  readonly resume: () => Promise<CordisXPlatformResult<never> | undefined>
  readonly beforeEffect?: () => boolean
}): Promise<
  { readonly kind: 'ok'; readonly response: T } | {
    readonly kind: 'failed'
    readonly result: CordisXPlatformResult<never>
  }
> {
  try {
    return { kind: 'ok', response: await input.startTurn() }
  } catch (error) {
    if (!isThreadNotLoadedPreDispatchError(error)) throw error
    if (input.beforeEffect?.() === false) throw error
    const resumeFailure = await input.resume()
    if (resumeFailure !== undefined) return { kind: 'failed', result: resumeFailure }
    return { kind: 'ok', response: await input.startTurn() }
  }
}
