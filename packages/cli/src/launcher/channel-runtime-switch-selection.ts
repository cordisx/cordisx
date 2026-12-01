import type { ChannelNativeSessions } from './channel-native-sessions.js'
import { type ChannelTaskPatch, parseChannelTaskPatch } from './channel-task-config.js'
import { channelTaskCatalog, validateChannelTaskSelection } from './channel-task-selection.js'
import { AGY_NATIVE_PROVIDER } from './channel-agy-native.js'
import { validateChannelSwitchProjectIntent } from './channel-runtime-switch-project-selection.js'

const normalize = (value: string) => value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const mentioned = (request: string, value: string) => {
  const name = normalize(value)
  if (!name || ['model', 'default', 'auto'].includes(name)) return false
  if (/^[a-z0-9]{1,3}$/u.test(name)) {
    return new RegExp(`(?:^|[^a-z0-9])${name}(?:$|[^a-z0-9])`, 'iu').test(request)
  }
  return normalize(request).includes(name)
}

/** Shorthand may omit a version, but an explicitly different version is not the same model. */
function conflictingModelVersion(request: string, value: string): boolean {
  const parts = value.toLocaleLowerCase().match(/[a-z]+|[0-9]+(?:\.[0-9]+)*/gu) ?? []
  const versions = parts.filter(part => /^[0-9]/u.test(part))
  if (!versions.length || !parts.some(part => /^[a-z]/u.test(part))) return false
  const expression = parts.map(part => /^[0-9]/u.test(part) ? '([0-9]+(?:\\.[0-9]+)*)?' : part)
    .join('[\\s._:/-]*')
  const pattern = new RegExp(`(?<![a-z0-9])${expression}(?![a-z0-9])`, 'giu')
  for (const match of request.matchAll(pattern)) {
    if (versions.some((version, index) => match[index + 1] && normalize(match[index + 1]!) !== normalize(version))) {
      return true
    }
    if (versions.length === 1 && match[1] === undefined) {
      const suffix = request.slice((match.index ?? 0) + match[0].length)
      const version = /^[\s._:/-]+([0-9]+(?:\.[0-9]+)*)(?![0-9.])(?!\s*(?:秒|分钟|分|小时|天|次|轮|条|字|tokens?))/iu
        .exec(suffix)?.[1]
      if (version && normalize(version) !== normalize(versions[0]!)) return true
    }
  }
  return false
}

const modelMentioned = (request: string, model: Record<string, unknown>) => {
  if ([model.id, model.label].some(value => typeof value === 'string' && conflictingModelVersion(request, value))) {
    return false
  }
  if (typeof model.id === 'string' && mentioned(request, model.id)) return true
  if (typeof model.label !== 'string') return false
  if (mentioned(request, model.label)) return true
  const terms = model.label.toLocaleLowerCase().match(/[a-z]{3,}/gu) ?? []
  return new Set(terms).size >= 2 && terms.every(term => mentioned(request, term))
}

/** Resolve only a unique admitted ID or label; never select by catalog order. */
export async function resolveChannelRuntimeSwitch(
  native: Pick<ChannelNativeSessions, 'modelOperation' | 'taskSelection' | 'validateTaskConfiguration' | 'projects'>,
  sourceSessionId: string,
  requested: unknown,
  fallback: ChannelTaskPatch = {},
  userText?: string,
) {
  const patch = parseChannelTaskPatch(requested)
  if (!patch.runtime) throw new Error('RUNTIME_SWITCH_SELECTION_REQUIRED')
  const source = await native.taskSelection(sourceSessionId).catch(() => fallback)
  const listed = await native.modelOperation('list', { runtime: patch.runtime })
  const catalog = channelTaskCatalog(listed)
  const raw = listed && typeof listed === 'object'
    ? listed as { providers?: unknown[]; agyNativeStatus?: unknown }
    : {}
  if (
    patch.runtime === 'agy' && patch.providerId === AGY_NATIVE_PROVIDER
    && !catalog.some(provider => provider.providerId === AGY_NATIVE_PROVIDER)
  ) {
    throw new Error(
      raw.agyNativeStatus === 'permission-required'
        ? 'EXTERNAL_RUNTIME_CONSENT_REQUIRED'
        : 'AGY_NATIVE_UNAVAILABLE',
    )
  }
  const provider = Array.isArray(raw.providers)
    ? raw.providers.find(value =>
      !!value && typeof value === 'object' && (value as { providerId?: unknown }).providerId === patch.providerId
    ) as { title?: unknown } | undefined
    : undefined
  const effective = { ...patch }
  let named: string[] = []
  if (userText) {
    if (
      patch.providerId && !mentioned(userText, patch.providerId)
      && !(typeof provider?.title === 'string' && mentioned(userText, provider.title))
    ) delete effective.providerId
    const selectedProjectId = await validateChannelSwitchProjectIntent(
      native,
      sourceSessionId,
      patch.projectId,
      source.projectId,
      userText,
    )
    if (selectedProjectId) effective.projectId = selectedProjectId
    else delete effective.projectId
    if (
      patch.effort !== undefined && patch.effort !== source.effort
      && (!mentioned(userText, patch.effort) || !/(?:effort|reasoning|思考|强度)/iu.test(userText))
    ) {
      throw new Error('EXPLICIT_EFFORT_SELECTION_REQUIRED')
    }
    if (
      patch.fast !== undefined && patch.fast !== source.fast
      && !(patch.fast
        ? /(?:fast.{0,8}(?:on|true|开启)|(?:开启|打开).{0,8}fast)/iu
        : /(?:fast.{0,8}(?:off|false|关闭)|(?:关闭|禁用).{0,8}fast)/iu).test(userText)
    ) {
      throw new Error('EXPLICIT_FAST_SELECTION_REQUIRED')
    }
    named = [
      ...new Set(catalog.flatMap(item =>
        (!effective.providerId || item.providerId === effective.providerId)
          ? item.models.filter(model => typeof model.id === 'string' && modelMentioned(userText, model))
            .map(model => model.id as string)
          : []
      )),
    ]
    if (named.length > 1) throw new Error('AMBIGUOUS_MODEL_PROVIDER')
    if (
      !patch.model && !named.length
      && /(?:gemini|gpt[-\s]?\d|neon|sonnet|opus|kimi|qwen|llama|deepseek[-\s]?[rv]\d)/iu.test(userText)
    ) {
      throw new Error('EXPLICIT_MODEL_SELECTION_REQUIRED')
    }
    if (!patch.model && named.length === 1) effective.model = named[0]!
  }
  const wanted = effective.model ? normalize(effective.model) : undefined
  const matches = catalog.flatMap(provider =>
    (!effective.providerId || provider.providerId === effective.providerId)
      ? provider.models.filter(model =>
        typeof model.id === 'string'
        && (wanted
          ? [model.id, model.label].some(value => typeof value === 'string' && normalize(value) === wanted)
          : model.id === provider.defaultModelId || !provider.defaultModelId && provider.models.length === 1)
      ).map(model => ({ providerId: provider.providerId, model: model.id as string, label: model.label }))
      : []
  )
  if (matches.length !== 1) {
    throw new Error(
      matches.length
        ? 'AMBIGUOUS_MODEL_PROVIDER'
        : wanted
        ? 'SELECTION_OUTSIDE_CATALOG'
        : 'RUNTIME_SWITCH_SELECTION_REQUIRED',
    )
  }
  const match = matches[0]!
  if (userText && patch.model && (named.length !== 1 || named[0] !== match.model)) {
    throw new Error('EXPLICIT_MODEL_SELECTION_REQUIRED')
  }
  const projectId = effective.projectId ?? source.projectId, effort = patch.effort ?? source.effort
  const fast = patch.fast ?? source.fast
  const selection: ChannelTaskPatch = {
    runtime: patch.runtime,
    providerId: match.providerId,
    model: match.model,
    ...(projectId ? { projectId } : {}),
    ...(effort ? { effort } : {}),
    ...(fast === undefined ? {} : { fast }),
  }
  validateChannelTaskSelection(catalog, selection)
  if (selection.runtime !== 'codex' && !selection.projectId) throw new Error('EXTERNAL_PROJECT_REQUIRED')
  await native.validateTaskConfiguration(selection, sourceSessionId)
  return { selection, modelLabel: typeof match.label === 'string' ? match.label : match.model }
}

/** A model-provided tool call is not itself evidence that the user requested the switch. */
export function channelRuntimeSwitchExplicitIntent(
  request: string | undefined,
  runtime: NonNullable<ChannelTaskPatch['runtime']>,
  model?: string,
  label?: string,
) {
  if (!request || request.length > 4096 || /[`\n\r]/u.test(request)) return false
  if (/(?:他说|她说|别人说|引用|例如|比如|示例).{0,30}[“「『"].*(?:切换|换到|换成|改用|switch)/iu.test(request)) {
    return false
  }
  if (
    /(?:不要|不必|无需|别|未要求|不能)\s*(?:(?:帮我|把|再|现在|去|先|继续)\s*){0,3}(?:切换|切到|换到|换成|改用|改成|转到|交给|交由|使用)/u
      .test(request)
    || /(?:do\s+not|don['’]?t)\s+(?:switch|change|move)/iu.test(request)
    || /^(?:请问|能否|是否|可不可以|能不能|should\s+we).{0,80}(?:切换|换到|换成|改用|switch)/iu.test(request)
  ) {
    return false
  }
  if (
    !/(?:切换|切到|换到|换成|改用|改成|转到|交给|交由|我要用|请用|使用|switch|change\s+to|move\s+to|^use\s)/iu.test(
      request,
    )
  ) {
    return false
  }
  const aliases: Record<NonNullable<ChannelTaskPatch['runtime']>, string[]> = {
    codex: ['codex'],
    'claude-code': ['claude code', 'claude-code', 'claude'],
    agy: ['agy', 'antigravity'],
    dsh: ['dsh', 'deepseek harness'],
  }
  const value = normalize(request)
  return aliases[runtime].some(alias => value.includes(normalize(alias)))
    && (model === undefined || [model, label].some(name =>
      typeof name === 'string'
      && !!normalize(name) && value.includes(normalize(name))
    ))
}
