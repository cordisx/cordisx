/** Apply the authorized provider selection while retaining user input and native controls. */
export function prepareManagedNativeDispatch(
  message,
  params,
  config,
  dispatch,
  marker,
  { object, configuredOverrides },
) {
  const nextConfig = { ...config }
  delete nextConfig[marker]
  if (dispatch.agentTask && (dispatch.serviceTier === 'priority' || dispatch.serviceTier === null)) {
    params.serviceTier = dispatch.serviceTier
  }
  if (message.method === 'thread/start') {
    params.modelProvider = dispatch.providerId
    params.model = dispatch.model
    params.config = dispatch.providerSource === 'config'
      ? configuredOverrides(nextConfig, dispatch.configOverrides)
      : { ...nextConfig, ...dispatch.configOverrides }
    if (typeof dispatch.reasoningEffort === 'string') {
      params.config.model_reasoning_effort = dispatch.reasoningEffort
      params.reasoningEffort = dispatch.reasoningEffort
    }
  } else {
    params.model = dispatch.model
    if (typeof dispatch.reasoningEffort === 'string') params.effort = dispatch.reasoningEffort
    if (Object.keys(nextConfig).length === 0) delete params.config
    else params.config = nextConfig
    const mode = object(params.collaborationMode)
    if (mode && object(mode.settings)) {
      params.collaborationMode = {
        ...mode,
        settings: {
          ...mode.settings,
          model: dispatch.model,
          ...(typeof dispatch.reasoningEffort === 'string' ? { reasoning_effort: dispatch.reasoningEffort } : {}),
        },
      }
    }
  }
}
/** Authorization witness derived from the actual native wire request, never renderer assertions. */
export function nativeResumeWitness(message, params) {
  return message.method === 'turn/start' && params.turnTrigger === 'resume_interrupted_task'
      && Array.isArray(params.input) && params.input.length === 0
      && params.toolOutput == null && params.responseItems == null
    ? { resumeInterrupted: true }
    : {}
}

/** An edit token cannot authorize an ordinary send or a tool result. */
export function nativeEditWitness(message, params) {
  return message.method === 'turn/start' && params.turnTrigger === 'edit_user_message'
      && Array.isArray(params.input) && params.input.length === 1
      && params.input[0]?.type === 'text' && typeof params.input[0].text === 'string'
      && params.input[0].text.trim().length > 0 && params.toolOutput == null && params.responseItems == null
    ? { editMessage: true }
    : {}
}
