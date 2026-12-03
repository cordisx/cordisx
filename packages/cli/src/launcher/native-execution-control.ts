import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import { record, valid } from './native-control-validation.js'

/** Dispatch execution reservations over the authenticated native control connection. */
export async function nativeExecutionControl(value: Record<string, unknown>, execution?: ChatExecutionPreferences) {
  if (value.type === 'execution-prepare') {
    if (!['thread/start', 'thread/resume', 'turn/start'].includes(String(value.method))) {
      throw new Error('Invalid native method')
    }
    const prepared = await execution?.prepare(String(value.method), record(value.params) ?? {}, record(value.context))
    return prepared
      ? { fields: prepared.params, captureId: prepared.captureId, contextRequired: prepared.contextRequired === true }
      : { fields: {} }
  }
  if (!valid(value.captureId)) throw new Error('Invalid execution capture')
  if (value.type === 'execution-queue-pin') return await execution?.pinQueueDispatch(value.captureId) ?? false
  if (value.type === 'execution-queue-unpin') execution?.unpinQueueDispatch(value.captureId)
  else if (value.type === 'execution-abandon') await execution?.abandon(value.captureId)
  else if (value.type === 'execution-uncertain') await execution?.uncertain(value.captureId)
  else {
    if (typeof value.accepted !== 'boolean') throw new Error('Invalid execution completion')
    await execution?.complete(value.captureId, value.accepted, value.result)
  }
}
