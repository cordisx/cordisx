import { type ChannelTaskDefaultsAction, normalizeChannelTaskDefaultsAction } from '../channel-task-defaults-proof.js'
import { parseChannelTaskConfig } from '../launcher/channel-task-config.js'
import type { ChannelManagerActionResult } from '../launcher/channel-manager-api.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown, max = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value)

function providers(value: unknown) {
  if (!Array.isArray(value) || value.length > 128) throw new Error('CHANNEL_TASK_CATALOG_UNAVAILABLE')
  return value.map(raw => {
    const row = object(raw)
    if (!text(row.providerId, 128) || !Array.isArray(row.models) || row.models.length > 10_000) {
      throw new Error('CHANNEL_TASK_CATALOG_UNAVAILABLE')
    }
    return {
      providerId: row.providerId,
      title: text(row.title) ? row.title : row.providerId,
      models: row.models.map(rawModel => {
        const model = object(rawModel), reasoning = object(model.reasoningCapabilities)
        if (!text(model.id)) throw new Error('CHANNEL_TASK_CATALOG_UNAVAILABLE')
        const efforts = reasoning.efforts
        if (
          efforts !== undefined && (!Array.isArray(efforts) || efforts.length > 32 || efforts.some(x => !text(x, 32)))
        ) {
          throw new Error('CHANNEL_TASK_CATALOG_UNAVAILABLE')
        }
        return {
          id: model.id,
          ...(text(model.label) ? { label: model.label } : {}),
          ...(Array.isArray(efforts) ? { reasoningCapabilities: { efforts } } : {}),
          ...(typeof model.supportsFastMode === 'boolean' ? { supportsFastMode: model.supportsFastMode } : {}),
        }
      }),
    }
  })
}

/** Execute only Host-reviewed profile task settings through the running Channel consumer. */
export async function serviceChannelTaskDefaults(input: {
  readonly action: ChannelTaskDefaultsAction
  readonly current: () => boolean
  readonly call?: (operation: string, args: unknown, beforeEffect?: () => boolean) => Promise<unknown>
}): Promise<ChannelManagerActionResult> {
  const action = normalizeChannelTaskDefaultsAction(input.action)
  if (!input.current() || !input.call) return { status: 'unavailable', code: 'CHANNEL_TASK_SETTINGS_UNAVAILABLE' }
  const operation = action.kind === 'config'
    ? 'task-config'
    : action.kind === 'catalog'
    ? 'model-list'
    : 'task-config-set'
  const args = action.kind === 'save' ? { config: action.config, expectedRevision: action.expectedRevision } : {}
  let result: Record<string, unknown>
  try {
    result = object(await input.call(operation, args, input.current))
  } catch (error) {
    if (error instanceof Error && error.message === 'REVISION_CONFLICT') {
      return { status: 'unavailable', code: 'REVISION_CONFLICT' }
    }
    throw new Error(action.kind === 'save' ? 'CHANNEL_TASK_RESULT_UNKNOWN' : 'CHANNEL_TASK_SETTINGS_UNAVAILABLE')
  }
  if (!input.current()) {
    throw new Error(action.kind === 'save' ? 'CHANNEL_TASK_RESULT_UNKNOWN' : 'CHANNEL_TASK_SETTINGS_UNAVAILABLE')
  }
  if (result.status !== 'ok') return { status: 'unavailable', code: 'CHANNEL_TASK_SETTINGS_UNAVAILABLE' }
  if (action.kind === 'catalog') {
    if (
      !Array.isArray(result.runtimes) || result.runtimes.length > 8 || !Array.isArray(result.projects)
      || result.projects.length > 4096
    ) {
      throw new Error('CHANNEL_TASK_CATALOG_UNAVAILABLE')
    }
    const task = {
      providers: providers(result.providers ?? []),
      runtimes: result.runtimes.map(raw => {
        const runtime = object(raw)
        if (!['codex', 'agy', 'dsh', 'claude-code'].includes(String(runtime.id))) {
          throw new Error('CHANNEL_TASK_CATALOG_UNAVAILABLE')
        }
        return {
          id: runtime.id,
          status: runtime.status === 'ok' ? 'ok' : 'unavailable',
          providers: providers(runtime.providers),
        }
      }),
      projects: result.projects.map(raw => {
        const project = object(raw)
        if (!text(project.projectId) || !text(project.name)) throw new Error('CHANNEL_TASK_CATALOG_UNAVAILABLE')
        return { projectId: project.projectId, name: project.name }
      }),
      projectAvailability: result.projectAvailability === 'unavailable' ? 'unavailable' : 'available',
    }
    if (Buffer.byteLength(JSON.stringify(task)) > 230 * 1024) throw new Error('CHANNEL_TASK_CATALOG_UNAVAILABLE')
    return { status: 'applied', task }
  }
  if (!Number.isSafeInteger(result.revision) || Number(result.revision) < 0) {
    throw new Error('CHANNEL_TASK_RESULT_UNKNOWN')
  }
  const config = parseChannelTaskConfig(result.config)
  if (
    action.kind === 'save'
    && (result.revision !== action.expectedRevision + 1 || JSON.stringify(config) !== JSON.stringify(action.config))
  ) {
    throw new Error('CHANNEL_TASK_RESULT_UNKNOWN')
  }
  return {
    status: 'applied',
    task: {
      revision: result.revision,
      config,
      ...(['codex', 'agy', 'dsh', 'claude-code'].includes(String(result.globalRuntime))
        ? { globalRuntime: result.globalRuntime }
        : {}),
      ...(result.globalRuntimeStatus === 'invalid' ? { globalRuntimeStatus: 'invalid' } : {}),
    },
  }
}
