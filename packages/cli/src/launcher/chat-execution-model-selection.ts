import { isDeepStrictEqual } from 'node:util'
import { executionIdentity } from './chat-execution-record-store.js'
import type { ChatExecutionRecord } from './chat-execution-preferences.js'

type Selection = { providerId: string; model: string } | null | undefined
type Expected = { value: ChatExecutionRecord['modelSelection']; record?: ChatExecutionRecord }

export function validateExecutionModelSelection(threadId: string, selection: Selection) {
  if (
    !executionIdentity(threadId) || selection && (
        !executionIdentity(selection.providerId) || !selection.model.trim() || selection.model.length > 512
        || /[\u0000-\u001f\u007f]/u.test(selection.model)
      )
  ) throw new Error('INVALID_MODEL_SELECTION')
}

export function updateExecutionModelSelection(
  records: Record<string, ChatExecutionRecord>,
  threadId: string,
  selection: Selection,
  expected?: Expected,
) {
  const id = JSON.stringify(['local', threadId])
  const record: ChatExecutionRecord = records[id] ?? {
    hostId: 'local',
    threadId,
    capturedDefaults: {},
    defaultsRevision: 0,
    revision: 0,
    application: 'unknown' as const,
  }
  if (
    expected && (!isDeepStrictEqual(record.modelSelection, expected.value)
      || expected.record !== undefined && !isDeepStrictEqual(record, expected.record))
  ) throw new Error('MODEL_SELECTION_CHANGED')
  if (selection === null) delete record.modelSelection
  else record.modelSelection = selection ? { status: 'confirmed', ...selection } : { status: 'unknown' }
  if (selection) record.effective = { ...record.effective, modelProvider: selection.providerId, model: selection.model }
  records[id] = record
}
