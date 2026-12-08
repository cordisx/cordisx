import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import { record, valid } from './native-control-validation.js'

export function isNativeExecutionControl(type: unknown) {
  return typeof type === 'string'
    && [
      'execution-prepare',
      'execution-complete',
      'execution-abandon',
      'execution-uncertain',
      'execution-queue-pin',
      'execution-queue-unpin',
    ].includes(type)
}

/** Dispatch execution reservations over the authenticated native control connection. */
export async function nativeExecutionControl(value: Record<string, unknown>, execution?: ChatExecutionPreferences) {
  if (value.type === 'execution-observed') {
    if (!valid(value.threadId)) throw new Error('Invalid execution thread')
    await execution?.observe(value.threadId, value.settings)
    return
  }
  if (value.type === 'execution-prepare') {
    if (!['thread/start', 'thread/resume', 'turn/start'].includes(String(value.method))) {
      throw new Error('Invalid native method')
    }
    let prepared
    try {
      prepared = await execution?.prepare(String(value.method), record(value.params) ?? {}, record(value.context))
    } catch (error) {
      if (error instanceof Error && error.message === 'EXECUTION_STATE_UNCONFIRMED') {
        return { executionError: 'EXECUTION_STATE_UNCONFIRMED' }
      }
      throw error
    }
    return prepared
      ? { fields: prepared.params, captureId: prepared.captureId, contextRequired: prepared.contextRequired === true }
      : { fields: {} }
  }
  if (!valid(value.captureId)) throw new Error('Invalid execution capture')
  if (value.type === 'execution-queue-pin') return await execution?.pinQueueDispatch(value.captureId) ?? false
  if (value.type === 'execution-queue-unpin') await execution?.unpinQueueDispatch(value.captureId)
  else if (value.type === 'execution-abandon') await execution?.abandon(value.captureId)
  else if (value.type === 'execution-uncertain') await execution?.uncertain(value.captureId)
  else {
    if (typeof value.accepted !== 'boolean') throw new Error('Invalid execution completion')
    await execution?.complete(value.captureId, value.accepted, value.result)
  }
}
