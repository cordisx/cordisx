/** Shared by the initial native row and the final app-server request. */
export function nativeQueueCanonicalPayload(text, metadata) {
  if (typeof text !== 'string' || text.length > 100_000) return undefined
  if (metadata == null) metadata = {}
  if (typeof metadata !== 'object' || Array.isArray(metadata)) return undefined
  const entries = []
  for (const name of Object.keys(metadata).sort()) {
    const value = metadata[name]
    // Native serialization drops undefined values. Any reserved marker or
    // non-string metadata must not acquire a queue authorization.
    if (value === undefined) continue
    // The current native desktop request builder supplies this fixed value
    // even when it was absent from the original row.
    if (name === 'client_type') {
      if (value !== 'desktop_app') return undefined
      continue
    }
    // These fixed values are added by Desktop after the user submits.
    if (name === 'in_space' || name === 'codex_app_used_dictation') {
      if (value !== 'false') return undefined
      continue
    }
    // The audited Desktop row builder attaches this bounded browser-context
    // setting while handling the user's Send. Bind the exact value to the row
    // so it cannot be substituted in the later native request.
    if (name === 'browser_preview_history_requested') {
      if (!['true', 'thread_attachment'].includes(value)) return undefined
    } else if (name !== 'source' || value !== 'codex') return undefined
    entries.push([name, value])
  }
  entries.push(['client_type', 'desktop_app'])
  entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  return JSON.stringify(['cordisx-queue-payload-v1', text, entries])
}

const clientTimeName = 'codex_apps_client_time_context'
const clientTimePattern =
  /^<timezone>([A-Za-z0-9_+./-]{1,128})<\/timezone>\n<current_date>(\d{4}-\d{2}-\d{2})<\/current_date>\nUse this client time context for user-facing dates, times, and schedules instead of the execution host's timezone and current date\.$/u

function validNativeClientTime(entry) {
  if (entry.kind !== 'application') return false
  const match = clientTimePattern.exec(entry.value)
  if (!match) return false
  try {
    const format = new Intl.DateTimeFormat('en-CA', {
      timeZone: match[1],
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
    const now = Date.now()
    return [-86_400_000, 0, 86_400_000].some(offset => format.format(new Date(now + offset)) === match[2])
  } catch {
    return false
  }
}

/** Canonicalize the native app-context envelope, keeping its contents opaque. */
export function nativeQueueCanonicalContext(value, kind) {
  if (value == null || Array.isArray(value) && value.length === 0) value = {}
  if (typeof value !== 'object' || Array.isArray(value)) return undefined
  const names = Object.keys(value).sort()
  if (names.length > 128) return undefined
  let size = 0
  const entries = []
  for (const name of names) {
    const entry = value[name]
    if (
      !name || name.length > 256 || /[\u0000-\u001f\u007f]/u.test(name)
      || entry === null || typeof entry !== 'object' || Array.isArray(entry)
      || !(Object.keys(entry).sort().join(',') === 'kind,value'
        || Object.keys(entry).sort().join(',') === 'kind,name,value' && entry.name === name)
      || typeof entry.kind !== 'string' || typeof entry.value !== 'string'
    ) return undefined
    // Desktop may regenerate its bounded clock context at dispatch, including
    // an immediate follow-up. Validate it in either case instead of binding
    // a stale date. Every other app-context entry remains exactly bound.
    if ((kind === 'queue' || kind === 'steer') && name === clientTimeName) {
      if (!validNativeClientTime(entry)) return undefined
      continue
    }
    size += name.length + entry.kind.length + entry.value.length
    if (size > 1_000_000) return undefined
    entries.push([name, entry.kind, entry.value])
  }
  return JSON.stringify(['cordisx-queue-context-v1', entries])
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const boundedText = value =>
  typeof value === 'string' && value.length > 0 && value.length <= 4096
  && !/[\u0000-\u001f\u007f]/u.test(value)

// Sort object keys while preserving native array order and values. Both ends
// operate on JSON data; unsupported values cannot stand in for a JSON value.
function orderedJson(value, depth = 0) {
  if (depth > 32) throw new Error('Invalid queued execution setting')
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value
  if (Array.isArray(value)) return value.map(item => orderedJson(item, depth + 1))
  if (!isObject(value) || Object.prototype.toString.call(value) !== '[object Object]') {
    throw new Error('Invalid queued execution setting')
  }
  return Object.fromEntries(
    Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [
      key,
      orderedJson(value[key], depth + 1),
    ]),
  )
}

export function nativeQueueExecution(host, cwd, roots, collaboration, profile, tier) {
  if (
    !boundedText(host) || !boundedText(cwd) || !Array.isArray(roots) || roots.length > 32
    || !roots.every(boundedText) || profile != null && !boundedText(profile) || tier != null && !boundedText(tier)
    || !isObject(collaboration) || !boundedText(collaboration.mode) || !isObject(collaboration.settings)
    || !boundedText(collaboration.settings.model)
  ) return undefined
  // Keep the digest of rows already issued by earlier Host versions.
  const legacy = profile === ':danger-full-access' && tier == null && collaboration.mode === 'default'
    && Object.keys(collaboration).sort().join(',') === 'mode,settings'
    && Object.keys(collaboration.settings).sort().join(',') === 'developer_instructions,model,reasoning_effort'
    && collaboration.settings.developer_instructions == null && boundedText(collaboration.settings.reasoning_effort)
  if (!legacy) {
    try {
      const exact = JSON.stringify([
        'cordisx-queue-execution-v2',
        host,
        cwd,
        roots,
        profile ?? null,
        tier ?? null,
        orderedJson(collaboration),
      ])
      return exact.length <= 1_000_000 ? exact : undefined
    } catch {
      return undefined
    }
  }
  return JSON.stringify([
    'cordisx-queue-execution-v1',
    host,
    cwd,
    roots,
    profile,
    collaboration.mode,
    collaboration.settings.model,
    collaboration.settings.reasoning_effort,
  ])
}

/** Bind the execution fields which Desktop will materialize when the row runs. */
export function nativeQueueExecutionFromRow(cwd, context, options, submissionOptions) {
  if (!isObject(context) || !isObject(options) || !isObject(submissionOptions)) return undefined
  if (
    !boundedText(options.agentMode) || options.shouldSendPermissionOverrides !== false
    || options.usePermissionSelection !== false || options.permissionSelection != null
    || submissionOptions.agentMode !== options.agentMode
    || submissionOptions.shouldSendPermissionOverrides !== options.shouldSendPermissionOverrides
    || submissionOptions.usePermissionSelection !== options.usePermissionSelection
    || submissionOptions.permissionSelection != null
  ) return undefined
  const execution = nativeQueueExecution(
    options.executionHostId,
    cwd,
    context.workspaceRoots,
    options.collaborationMode,
    options.permissionProfileId,
    options.serviceTier,
  )
  const saved = nativeQueueExecution(
    submissionOptions.executionHostId,
    cwd,
    context.workspaceRoots,
    submissionOptions.collaborationMode,
    submissionOptions.permissionProfileId,
    submissionOptions.serviceTier,
  )
  return execution !== undefined && execution === saved ? execution : undefined
}

/** Default-mode Desktop turns may omit collaborationMode and carry model + effort directly. */
export function nativeQueueWireCollaboration(params) {
  if (!isObject(params)) return undefined
  if (params.collaborationMode != null) {
    return params.effort == null ? params.collaborationMode : undefined
  }
  if (!boundedText(params.model) || params.effort != null && !boundedText(params.effort)) return undefined
  return {
    mode: 'default',
    settings: {
      developer_instructions: null,
      model: params.model,
      reasoning_effort: params.effort ?? null,
    },
  }
}

/** Read the same bounded execution fields from Desktop's final turn request. */
export function nativeQueueExecutionFromWire(params) {
  if (!isObject(params) || !Array.isArray(params.environments) || params.environments.length !== 1) return undefined
  const environment = params.environments[0]
  if (
    !isObject(environment) || Object.keys(environment).sort().join(',') !== 'cwd,environmentId,runtimeWorkspaceRoots'
  ) {
    return undefined
  }
  return nativeQueueExecution(
    environment.environmentId,
    environment.cwd,
    environment.runtimeWorkspaceRoots,
    nativeQueueWireCollaboration(params),
    params.permissions,
    params.serviceTier,
  )
}

export function nativeQueueCombinedContext(context, execution, annotations, enrichment) {
  if (enrichment !== undefined) {
    return JSON.stringify([
      'cordisx-queue-associated-context-v3',
      context,
      execution ?? null,
      annotations ?? null,
      enrichment,
    ])
  }
  if (annotations !== undefined) {
    return JSON.stringify(['cordisx-queue-associated-context-v2', context, execution ?? null, annotations])
  }
  return execution === undefined ? context : JSON.stringify(['cordisx-queue-associated-context-v1', context, execution])
}
