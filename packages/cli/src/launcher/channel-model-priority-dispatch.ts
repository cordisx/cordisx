import type { ChannelEventRef } from '@cordisx/channel-runtime'
import { channelDispatchAllowed } from './channel-group-access.js'
import { channelCommandDenied } from './channel-conversation-policy.js'
import {
  channelTaskChangeAllowed,
  channelTaskDefaults,
  channelTaskFields,
  type ChannelTaskPatch,
} from './channel-task-config.js'
import type { ChannelConversationState, ChannelConversationStore } from './channel-conversation-store.js'
import type { ChannelTaskSettings } from './channel-task-settings.js'
import type { ChannelModelCandidate } from './channel-model-priority.js'
import { CORDISX_RUNTIMES } from '../config/default-runtime.js'

/** Some scoped selections produce the same settings for every global runtime. */
function channelDefaultsIndependentOfGlobal(
  captured: ChannelConversationState,
  event: ChannelEventRef,
): boolean {
  try {
    const choices = CORDISX_RUNTIMES.map(runtime => {
      const patch = channelTaskDefaults(captured.taskConfig, captured.policy, event, runtime)
      return JSON.stringify(Object.entries(patch).sort(([left], [right]) => left.localeCompare(right)))
    })
    return choices.every(value => value === choices[0])
  } catch {
    // Equal-rank conflicts may themselves depend on the less-specific runtime.
    return false
  }
}

/** Selection fails before native dispatch; do not turn a catalog error into an uncertain effect. */
export async function channelCreationSelectionFailure(
  store: ChannelConversationStore,
  captured: ChannelConversationState,
  event: ChannelEventRef,
  jobId: string,
  error: unknown,
) {
  const message = error instanceof Error ? error.message : ''
  const code = message.startsWith('GLOBAL_RUNTIME_CONFIGURATION_INVALID:')
    ? 'GLOBAL_RUNTIME_CONFIGURATION_INVALID'
    : message
  if (
    ![
      'GLOBAL_RUNTIME_CONFIGURATION_INVALID',
      'MODEL_CATALOG_UNAVAILABLE',
      'SELECTION_OUTSIDE_CATALOG',
      'AMBIGUOUS_MODEL_PROVIDER',
      'FAST_NOT_SUPPORTED',
      'MODEL_EFFORT_UNAVAILABLE',
      'MODEL_EFFORT_UNSUPPORTED',
      'EXTERNAL_SETTINGS_UNAVAILABLE',
      'EXTERNAL_RUNTIME_UNAVAILABLE',
      'PROJECT_AUTHORITY_UNAVAILABLE',
    ].includes(code)
  ) throw error
  await store.mutate(state => {
    const job = state.jobs[jobId]
    if (job?.state !== 'dispatching') return
    if (
      state.taskConfigRevision !== captured.taskConfigRevision || state.policyRevision !== captured.policyRevision
      || state.modelPriority.revision !== captured.modelPriority.revision || !state.policy.enabled
      || !channelDispatchAllowed(state, event)
    ) {
      job.state = 'queued'
      return
    }
    job.state = 'failed'
    job.code = code
    job.failureNotice ??= 'pending'
  })
  return { state: 'stop' as const }
}

/** A stalled catalog read cannot hold an incoming Channel job indefinitely. */
export async function boundedChannelSelectionValidation(
  validate: () => Promise<unknown>,
  timeoutMs = 5_000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      validate(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('MODEL_PRIORITY_CATALOG_TIMEOUT')), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function channelPriorityFenceCurrent(
  store: ChannelConversationStore,
  fence: { priority: number; taskConfig: number; policy: number },
  event: ChannelEventRef,
  jobId: string,
): boolean {
  const state = store.snapshot()
  return state.modelPriority.revision === fence.priority && state.taskConfigRevision === fence.taskConfig
    && state.policyRevision === fence.policy && state.policy.enabled && channelDispatchAllowed(state, event)
    && state.jobs[jobId]?.state === 'dispatching'
}

/** Select only before native dispatch; stale policy is requeued without creating a turn. */
export async function selectChannelCreationModel(input: {
  readonly store: ChannelConversationStore
  readonly captured: ChannelConversationState
  readonly tasks: ChannelTaskSettings
  readonly preflight?: (
    candidate: ChannelModelCandidate,
    signal?: AbortSignal,
    beforeProbe?: () => Promise<boolean>,
  ) => Promise<boolean>
  readonly evidence?: (
    candidate: ChannelModelCandidate,
    signal?: AbortSignal,
    beforeProbe?: () => Promise<boolean>,
  ) => Promise<import('./channel-model-connectivity.js').ChannelConnectivityEvidence>
  readonly externalEvidence?: (
    runtime: import('./channel-external-records.js').ChannelExternalRuntime,
    candidate: ChannelModelCandidate,
    signal?: AbortSignal,
    beforeProbe?: () => Promise<boolean>,
  ) => Promise<import('./channel-model-connectivity.js').ChannelConnectivityEvidence>
  readonly signal: AbortSignal
  readonly event: ChannelEventRef
  readonly jobId: string
  readonly autoCreate: boolean
  readonly continuing: boolean
}): Promise<
  | {
    state: 'ready'
    settings?: ChannelTaskPatch
    fence?: { priority: number; taskConfig: number; policy: number }
    globalDefault?: NonNullable<ChannelTaskPatch['runtime']>
  }
  | { state: 'stop' }
> {
  const { store, captured, tasks, event, jobId } = input
  if (!input.autoCreate) return { state: 'ready' }
  const globalDefault = channelDefaultsIndependentOfGlobal(captured, event) ? undefined : await tasks.defaultRuntime()
  const capturedFence = {
    priority: captured.modelPriority.revision,
    taskConfig: captured.taskConfigRevision,
    policy: captured.policyRevision,
  }
  const current = async () => {
    try {
      return channelPriorityFenceCurrent(store, capturedFence, event, jobId)
        && (globalDefault === undefined || await tasks.defaultRuntime() === globalDefault)
    } catch {
      return false
    }
  }
  const ready = (settings?: ChannelTaskPatch, fence?: typeof capturedFence) => ({
    state: 'ready' as const,
    ...(settings ? { settings } : {}),
    ...(fence || globalDefault !== undefined ? { fence: fence ?? capturedFence } : {}),
    ...(globalDefault !== undefined ? { globalDefault } : {}),
  })
  const defaults = channelTaskDefaults(captured.taskConfig, captured.policy, event, globalDefault)
  const runtime = defaults.runtime && defaults.runtime !== 'codex' ? defaults.runtime : undefined
  if (runtime && !input.externalEvidence) {
    // Never use a Codex-specific probe as evidence for an external runtime.
    if (!input.continuing && captured.modelPriority.candidates.length) {
      const selectionCurrent = await current()
      await store.mutate(state => {
        const job = state.jobs[jobId]
        if (job?.state === 'dispatching') {
          if (
            !selectionCurrent || state.modelPriority.revision !== captured.modelPriority.revision
            || state.taskConfigRevision !== captured.taskConfigRevision
            || state.policyRevision !== captured.policyRevision
            || !state.policy.enabled || !channelDispatchAllowed(state, event)
          ) {
            job.state = 'queued'
            return
          }
          job.state = 'failed'
          job.code = 'EXTERNAL_MODEL_PRIORITY_UNAVAILABLE'
          job.failureNotice ??= 'pending'
        }
      })
      return { state: 'stop' }
    }
    return ready(await tasks.defaults(event, globalDefault))
  }
  const evidence = runtime && input.externalEvidence
    ? (candidate: ChannelModelCandidate, signal?: AbortSignal, before?: () => Promise<boolean>) =>
      input.externalEvidence!(runtime, candidate, signal, before)
    : input.evidence
  const preflight = runtime && evidence
    ? async (candidate: ChannelModelCandidate, signal?: AbortSignal, before?: () => Promise<boolean>) =>
      await evidence(candidate, signal, before) === 'healthy'
    : input.preflight
  const priority = !input.continuing ? captured.modelPriority : undefined
  if (!priority?.candidates.length) return ready(await tasks.defaults(event, globalDefault))
  const fence = {
    priority: priority.revision,
    taskConfig: captured.taskConfigRevision,
    policy: captured.policyRevision,
  }
  let candidates = priority.candidates
  let requireHealthyFallback = false
  if (defaults.providerId || defaults.model) {
    const initial = await tasks.defaults(event, globalDefault)
    const position = candidates.findIndex(candidate =>
      candidate.providerId === initial.providerId && candidate.model === initial.model
    )
    if (!evidence || !initial.providerId || !initial.model) {
      return ready(initial)
    }
    const candidate = { providerId: initial.providerId, model: initial.model }
    const initialEvidence = await evidence(
      candidate,
      input.signal,
      current,
    ).catch(() => 'inconclusive' as const)
    if (!await current()) {
      await store.mutate(state => {
        if (state.jobs[jobId]?.state === 'dispatching') state.jobs[jobId]!.state = 'queued'
      })
      return { state: 'stop' }
    }
    if (initialEvidence !== 'unavailable') return ready(initial, fence)
    // If a default is absent from the list, it still stays first while healthy;
    // only an explicit failure permits considering the configured candidates.
    candidates = position < 0 ? candidates : candidates.slice(position + 1)
    requireHealthyFallback = true
  }
  let settings: ChannelTaskPatch | undefined
  try {
    for (const candidate of candidates) {
      const selection = { ...defaults, ...candidate }
      if (
        channelTaskFields(candidate).some(command => channelCommandDenied(captured.policy, event, command))
        || !channelTaskChangeAllowed(captured.taskConfig, captured.policy, event, candidate, selection)
      ) continue
      try {
        await boundedChannelSelectionValidation(() => tasks.validate(selection))
      } catch (error) {
        if (
          error instanceof Error
          && ['SELECTION_OUTSIDE_CATALOG', 'FAST_NOT_SUPPORTED', 'MODEL_EFFORT_UNAVAILABLE', 'MODEL_EFFORT_UNSUPPORTED']
            .includes(error.message)
        ) continue
        throw error
      }
      if (!await current()) break
      if (requireHealthyFallback && runtime) {
        if (!evidence || await evidence(candidate, input.signal, current) !== 'healthy') continue
      } else {
        if (!preflight || !await preflight(candidate, input.signal, current)) continue
        if (requireHealthyFallback && (!evidence || await evidence(candidate, input.signal, current) !== 'healthy')) {
          continue
        }
      }
      settings = selection
      break
    }
  } catch {
    // Preflight cannot create a native effect; unavailable authority stops selection.
  }
  const state = store.snapshot()
  if (
    state.modelPriority.revision !== priority.revision || state.taskConfigRevision !== captured.taskConfigRevision
    || state.policyRevision !== captured.policyRevision || !state.policy.enabled
    || !channelDispatchAllowed(state, event) || state.jobs[jobId]?.state !== 'dispatching' || !await current()
  ) {
    await store.mutate(state => {
      if (state.jobs[jobId]?.state === 'dispatching') state.jobs[jobId]!.state = 'queued'
    })
    return { state: 'stop' }
  }
  if (settings) {
    return ready(settings, fence)
  }
  await store.mutate(state => {
    const job = state.jobs[jobId]
    if (job?.state === 'dispatching') {
      job.state = 'failed'
      job.code = 'MODEL_PRIORITY_UNAVAILABLE'
      job.failureNotice ??= 'pending'
    }
  })
  return { state: 'stop' }
}
