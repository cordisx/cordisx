import { configuredOverrides, optionsAuthority } from './native-configured-overrides.mjs'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const validToken = value => typeof value === 'string' && /^[^\0\r\n]{16,256}$/u.test(value)
export const sameThreadPath = (params, thread) =>
  params.path == null || (typeof thread?.path === 'string' && thread.path !== '' && params.path === thread.path)

/** Refresh recognized persisted managed routes without changing the selected provider or inventing a Send. */
export async function prepareManagedResume(message, { nativeCall, controlCall, allowConfigured = false }) {
  const params = message.params
  // Native path/history overrides can select history other than the named thread.
  if (
    params.history != null
    || (params.path != null && (typeof params.path !== 'string' || params.path === ''))
  ) return undefined
  const read = await nativeCall('thread/read', { threadId: params.threadId, includeTurns: false })
  const thread = read?.thread
  const persistedModel = typeof thread?.model === 'string' && thread.model !== '' ? thread.model : undefined
  const requestedModel = typeof params.model === 'string' && params.model !== '' ? params.model : persistedModel
  if (
    thread?.id !== params.threadId || !['idle', 'notLoaded', 'systemError'].includes(thread.status?.type)
    || !sameThreadPath(params, thread)
    || typeof thread.modelProvider !== 'string' || thread.modelProvider === 'openai'
    || (allowConfigured && persistedModel === undefined)
    || (params.modelProvider != null && params.modelProvider !== thread.modelProvider)
    || (params.config?.model_provider !== undefined && params.config.model_provider !== thread.modelProvider)
  ) return undefined
  // Only an exact persisted-pair reconciliation uses ordinary configured-provider admission.
  const prepared = await controlCall(allowConfigured ? 'resume' : 'managed-resume', {
    threadId: params.threadId,
    providerId: thread.modelProvider,
    ...(requestedModel === undefined ? {} : { model: requestedModel }),
  })
  if (prepared?.kind !== 'resume' || !validToken(prepared.resumeToken) || !object(prepared.configOverrides)) {
    return undefined
  }
  const overrides = prepared.configOverrides
  const existing = object(params.config)
  const config = overrides[optionsAuthority] === undefined
    ? { ...existing, ...overrides }
    : configuredOverrides(existing, overrides)
  const fallbackModel = typeof prepared.model === 'string' && prepared.model !== '' ? prepared.model : undefined
  const effort = params.reasoningEffort == null && efforts.has(thread.reasoningEffort)
      && (existing?.model_reasoning_effort === undefined || existing.model_reasoning_effort === thread.reasoningEffort)
    ? thread.reasoningEffort
    : undefined
  return {
    threadId: params.threadId,
    resumeToken: prepared.resumeToken,
    message: {
      ...message,
      params: {
        ...params,
        ...(fallbackModel === undefined ? {} : { model: fallbackModel }),
        config: { ...config, ...(effort === undefined ? {} : { model_reasoning_effort: effort }) },
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      },
    },
  }
}

/** Preserve an exact persisted effort only when resume did not explicitly select one. */
export function persistedResumeEffort(params, thread) {
  return params.reasoningEffort == null && ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
      .includes(thread?.reasoningEffort)
    ? { config: { ...object(params.config), model_reasoning_effort: thread.reasoningEffort } }
    : {}
}

/** Preserve persisted effort before lifecycle tracking can make managed preparation unavailable. */
export async function preserveNativeResumeEffort(message, nativeCall) {
  const params = object(message?.params)
  if (
    message?.method !== 'thread/resume' || !params || typeof params.threadId !== 'string'
    || params.reasoningEffort != null || params.history != null
    || (params.path != null && (typeof params.path !== 'string' || params.path === ''))
  ) return message
  const read = await nativeCall('thread/read', { threadId: params.threadId, includeTurns: false })
  const thread = read?.thread
  if (
    thread?.id !== params.threadId || !efforts.has(thread.reasoningEffort)
    || !sameThreadPath(params, thread)
    || !['idle', 'notLoaded', 'systemError'].includes(thread.status?.type)
    || params.model != null && params.model !== thread.model
    || params.modelProvider != null && params.modelProvider !== thread.modelProvider
    || params.config?.model_provider != null && params.config.model_provider !== thread.modelProvider
    || params.config?.model_reasoning_effort != null && params.config.model_reasoning_effort !== thread.reasoningEffort
  ) return message
  return {
    ...message,
    params: {
      ...params,
      reasoningEffort: thread.reasoningEffort,
      config: { ...object(params.config), model_reasoning_effort: thread.reasoningEffort },
    },
  }
}

/** Recover a missing-provider resume for a persisted managed thread, falling back if its model was retired. */
export async function recoverManagedResume(id, params, providerId, failureLine, ports) {
  const { recoveringTurns, switching, lifecyclePending, nativeCall, controlCall, cancelledRecovery, writeDesktop } =
    ports
  if (
    recoveringTurns.has(params.threadId) || switching.has(params.threadId)
    || lifecyclePending(params.threadId)
  ) {
    await writeDesktop(failureLine)
    return
  }
  recoveringTurns.add(params.threadId)
  try {
    const read = await nativeCall('thread/read', { threadId: params.threadId, includeTurns: false })
    const persistedProviderId = read?.thread?.modelProvider
    const persistedModel = typeof read?.thread?.model === 'string' && read.thread.model !== ''
      ? read.thread.model
      : undefined
    if (persistedProviderId !== providerId || providerId === 'openai') {
      throw new Error('Native thread is not managed')
    }
    const prepared = await controlCall('resume', {
      threadId: params.threadId,
      providerId,
      ...(persistedModel === undefined ? {} : { model: persistedModel }),
    })
    const overrides = object(prepared?.configOverrides)
    const model = typeof prepared?.model === 'string' && prepared.model !== ''
      ? prepared.model
      : persistedModel
    if (
      prepared?.kind !== 'resume' || !validToken(prepared.resumeToken) || overrides === undefined
      || typeof model !== 'string' || model === ''
    ) {
      throw new Error('Managed resume rejected')
    }
    let result
    try {
      const config = overrides[optionsAuthority] === undefined
        ? { ...object(params.config), ...overrides, model_provider: providerId, model }
        : configuredOverrides(object(params.config), {
          ...overrides,
          model_provider: providerId,
          model,
        })
      result = await nativeCall('thread/resume', {
        ...params,
        modelProvider: providerId,
        model,
        config,
        ...persistedResumeEffort({ ...params, config }, read?.thread),
      })
      if (result?.thread?.id !== params.threadId) throw new Error('Managed resume returned another thread')
    } catch (error) {
      await controlCall('resume-complete', {
        threadId: params.threadId,
        resumeToken: prepared.resumeToken,
        succeeded: false,
      }).catch(() => undefined)
      throw error
    }
    const completed = await controlCall('resume-complete', {
      threadId: params.threadId,
      resumeToken: prepared.resumeToken,
      succeeded: true,
    })
    if (completed !== true) throw new Error('Managed resume completion rejected')
    await writeDesktop({ id, result })
  } catch {
    // The original native failure stays authoritative whenever the Host cannot vouch for the provider.
    await writeDesktop(failureLine)
  } finally {
    recoveringTurns.delete(params.threadId)
    cancelledRecovery.delete(params.threadId)
  }
}
