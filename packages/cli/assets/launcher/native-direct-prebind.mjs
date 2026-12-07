const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 512

/** Prepare an unloaded Desktop target without writing or replaying a turn. */
export async function prebindDesktopTarget(message, ports) {
  const p = message?.params
  if (message?.method !== 'turn/start' || !text(p?.threadId) || !Array.isArray(p.input)) return undefined
  const threadId = p.threadId
  if (ports.busy(threadId)) return undefined
  ports.begin(threadId)
  let resumeToken, committed = false
  try {
    const thread = (await ports.nativeCall('thread/read', { threadId, includeTurns: false }))?.thread
    if (
      thread?.id !== threadId || thread.status?.type !== 'notLoaded' || thread.ephemeral === true
      || !text(thread.modelProvider) || thread.modelProvider === 'openai' || !text(thread.model)
      || p.modelProvider != null && p.modelProvider !== thread.modelProvider
      || p.config?.model_provider != null && p.config.model_provider !== thread.modelProvider
    ) return undefined
    if (ports.route(threadId, thread.modelProvider)) return undefined
    if (!await ports.targetAllowed(threadId)) return undefined
    const prepared = await ports.controlCall('resume', {
      threadId,
      providerId: thread.modelProvider,
      model: thread.model,
    })
    if (prepared?.kind !== 'resume' || !text(prepared.resumeToken) || !object(prepared.configOverrides)) {
      return undefined
    }
    resumeToken = prepared.resumeToken
    if (ports.cancelled(threadId) || !await ports.targetAllowed(threadId)) return undefined
    ports.onResumeAttempt?.()
    const resumed = await ports.nativeCall('thread/resume', {
      threadId,
      modelProvider: thread.modelProvider,
      model: thread.model,
      config: prepared.configOverrides,
      excludeTurns: true,
    })
    if (
      resumed?.thread?.id !== threadId
      || resumed.modelProvider !== thread.modelProvider || resumed.model !== thread.model
    ) return undefined
    committed = await ports.controlCall('resume-complete', { threadId, resumeToken, succeeded: true }) === true
    if (!committed) return undefined
    const route = ports.route(threadId, thread.modelProvider)
    const current = (await ports.nativeCall('thread/read', { threadId, includeTurns: false }))?.thread
    if (
      !route || ports.cancelled(threadId) || current?.id !== threadId
      || current.modelProvider !== thread.modelProvider || current.model !== thread.model
      || !await ports.targetAllowed(threadId) || ports.route(threadId, thread.modelProvider) !== route
    ) return undefined
    return { threadId, providerId: thread.modelProvider, route }
  } catch {
    return undefined
  } finally {
    if (resumeToken && !committed) {
      await ports.controlCall('resume-complete', { threadId, resumeToken, succeeded: false }).catch(() => undefined)
    }
    ports.end(threadId)
  }
}
