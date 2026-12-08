const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const validToken = value => typeof value === 'string' && /^[^\0\r\n]{16,256}$/u.test(value)

// A persisted history can exist after its executable session has been unloaded.
// Replay only the exact missing-thread rejection, never a timeout or failed turn.
export async function recoverUnloadedTurn(id, params, failureLine, expectedProvider, ports) {
  const { recoveringTurns, switching, lifecyclePending, nativeCall, controlCall, cancelledRecovery, writeDesktop } =
    ports
  const threadId = params.threadId
  if (recoveringTurns.has(threadId) || switching.has(threadId) || lifecyclePending(threadId)) {
    await writeDesktop(failureLine)
    return
  }
  recoveringTurns.add(threadId)
  let resumeToken
  let committed = false
  let replayAttempted = false
  try {
    const read = await nativeCall('thread/read', { threadId, includeTurns: false })
    const thread = object(read?.thread)
    if (
      thread?.id !== threadId
      || !(expectedProvider === undefined ? ['notLoaded'] : ['idle', 'notLoaded', 'systemError']).includes(
        thread.status?.type,
      )
      || typeof thread.modelProvider !== 'string' || thread.modelProvider === 'openai'
      || (expectedProvider !== undefined && expectedProvider !== thread.modelProvider)
      || typeof thread.model !== 'string' || thread.model === ''
      || thread.ephemeral === true
    ) throw new Error('Missing thread is not an unloaded managed session')
    const prepared = await controlCall('resume', {
      threadId,
      providerId: thread.modelProvider,
      model: thread.model,
    })
    if (prepared?.kind !== 'resume' || !validToken(prepared.resumeToken) || !object(prepared.configOverrides)) {
      throw new Error('Managed recovery rejected')
    }
    resumeToken = prepared.resumeToken
    if (expectedProvider !== undefined && thread.status.type !== 'notLoaded') {
      await nativeCall('thread/unsubscribe', { threadId })
    }
    const resumed = await nativeCall('thread/resume', {
      threadId,
      modelProvider: thread.modelProvider,
      model: thread.model,
      config: prepared.configOverrides,
      excludeTurns: true,
    })
    if (
      resumed?.thread?.id !== threadId || resumed.modelProvider !== thread.modelProvider
      || resumed.model !== thread.model || resumed.thread.status?.type !== 'idle'
    ) throw new Error('Recovery did not acknowledge the same idle thread and provider')
    committed = await controlCall('resume-complete', { threadId, resumeToken, succeeded: true }) === true
    if (!committed) throw new Error('Managed recovery completion rejected')
    const current = await nativeCall('thread/read', { threadId, includeTurns: false })
    if (
      cancelledRecovery.has(threadId) || current?.thread?.id !== threadId
      || current.thread.status?.type !== 'idle' || current.thread.modelProvider !== thread.modelProvider
      || current.thread.model !== thread.model
    ) {
      throw new Error('Recovered thread changed before replay')
    }
    // The replay uses a private id but preserves all original parameters and
    // native permission checks. Its result is delivered once under the original id.
    replayAttempted = true
    const result = await nativeCall('turn/start', params)
    await writeDesktop({ id, result })
  } catch (error) {
    if (resumeToken !== undefined && !committed) {
      await controlCall('resume-complete', { threadId, resumeToken, succeeded: false }).catch(() => undefined)
    }
    // Once replay was attempted, the original missing-thread failure is no
    // longer authoritative. Preserve a native rejection or report uncertainty
    // rather than falsely telling Desktop that the message was never sent.
    await writeDesktop(
      replayAttempted
        ? {
          id,
          error: error.nativeError ?? {
            code: -32000,
            message: 'Recovered turn result is unknown. Check thread history before retrying.',
          },
        }
        : failureLine,
    )
  } finally {
    recoveringTurns.delete(threadId)
    cancelledRecovery.delete(threadId)
  }
}
