import { isDeepStrictEqual } from 'node:util'

const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
const executionFields = [
  'approvalPolicy',
  'sandbox',
  'sandboxPolicy',
  'effort',
  'collaborationMode',
  'permissions',
  'serviceTier',
]
const executionConfig = [
  'model_reasoning_effort',
  'sandbox_workspace_write.network_access',
  'service_tier',
  'sandbox_workspace_write.writable_roots',
  'sandbox_workspace_write.exclude_tmpdir_env_var',
  'sandbox_workspace_write.exclude_slash_tmp',
]
export function executionSnapshot(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return undefined
  const result = {}
  for (const field of executionFields) if (Object.hasOwn(params, field)) result[field] = structuredClone(params[field])
  const config = Object.fromEntries(
    executionConfig.flatMap(field =>
      Object.hasOwn(object(params.config), field) ? [[field, structuredClone(params.config[field])]] : []
    ),
  )
  if (Object.keys(config).length) result.config = config
  else if (Object.hasOwn(params, 'config')) result.config = params.config === null ? null : {}
  return result
}
function originalExecution(final, original, prepared) {
  if (!original || !prepared) return final
  const result = { ...final }
  for (const field of executionFields) {
    if (!isDeepStrictEqual(final[field], prepared[field])) continue
    if (Object.hasOwn(original, field)) result[field] = original[field]
    else delete result[field]
  }
  const config = { ...object(final.config) }
  for (const field of executionConfig) {
    if (!isDeepStrictEqual(object(final.config)[field], object(prepared.config)[field])) continue
    if (Object.hasOwn(object(original.config), field)) config[field] = original.config[field]
    else delete config[field]
  }
  if (Object.keys(config).length || Object.hasOwn(final, 'config')) {
    result.config = original.config === null && final.config === null ? null : config
  } else delete result.config
  return result
}
const route = params =>
  JSON.stringify([
    params.threadId ?? null,
    params.model ?? null,
    params.modelProvider ?? null,
    params.cwd ?? null,
    object(params.config).model_provider ?? null,
    object(params.config).model ?? null,
  ])

/** Recompute only before the native stream write, preserving the final request and its route. */
export async function prepareExecutionWrite(chat, requestId, message, original, previous) {
  if (
    !message || !['thread/start', 'thread/resume', 'turn/start'].includes(message.method) || !message.params
    || typeof message.params !== 'object'
  ) return false
  const originalRoute = route(message.params)
  for (let attempt = 0; attempt < 3; attempt++) {
    await chat.abandon(requestId)
    const prepared = await chat.prepare(message.method, originalExecution(message.params, original, previous))
    try {
      chat.track(requestId, prepared.captureId)
    } catch (error) {
      await chat.abandonCapture(prepared.captureId).catch(() => undefined)
      throw error
    }
    if (route(prepared.params) !== originalRoute) throw new Error('Execution route changed before dispatch')
    if (typeof prepared.captureId !== 'string') {
      message.params = prepared.params
      return false
    }
    if (await chat.pinQueue(requestId)) {
      message.params = prepared.params
      return true
    }
  }
  throw new Error('Execution settings changed before dispatch')
}
