import { configuredOverrides, optionsAuthority } from './native-configured-overrides.mjs'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const validToken = value => typeof value === 'string' && /^[^\0\r\n]{16,256}$/u.test(value)

/** Refresh recognized persisted managed routes without changing the selected provider or inventing a Send. */
export async function prepareManagedResume(message, { nativeCall, controlCall, allowConfigured = false }) {
  const params = message.params
  // Native path/history overrides can select history other than the named thread.
  if (params.path != null || params.history != null) return undefined
  const read = await nativeCall('thread/read', { threadId: params.threadId, includeTurns: false })
  const thread = read?.thread
  if (
    thread?.id !== params.threadId || !['idle', 'notLoaded', 'systemError'].includes(thread.status?.type)
    || typeof thread.modelProvider !== 'string' || thread.modelProvider === 'openai'
    || typeof thread.model !== 'string' || thread.model === ''
    || (params.modelProvider != null && params.modelProvider !== thread.modelProvider)
    || (params.config?.model_provider !== undefined && params.config.model_provider !== thread.modelProvider)
  ) return undefined
  // Only an exact persisted-pair reconciliation uses ordinary configured-provider admission.
  const prepared = await controlCall(allowConfigured ? 'resume' : 'managed-resume', {
    threadId: params.threadId,
    providerId: thread.modelProvider,
    model: typeof params.model === 'string' ? params.model : thread.model,
  })
  if (prepared?.kind !== 'resume' || !validToken(prepared.resumeToken) || !object(prepared.configOverrides)) {
    return undefined
  }
  const overrides = prepared.configOverrides
  const existing = object(params.config)
  const config = overrides[optionsAuthority] === undefined
    ? { ...existing, ...overrides }
    : configuredOverrides(existing, overrides)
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
    || params.reasoningEffort != null || params.path != null || params.history != null
  ) return message
  const read = await nativeCall('thread/read', { threadId: params.threadId, includeTurns: false })
  const thread = read?.thread
  if (
    thread?.id !== params.threadId || !efforts.has(thread.reasoningEffort)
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
