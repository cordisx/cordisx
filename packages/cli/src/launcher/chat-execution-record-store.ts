import { readFile } from 'node:fs/promises'
import { parseChatExecutionSettings } from '../chat-execution-settings.js'
import type { ChatExecutionRecord } from './chat-execution-preferences.js'

export const executionIdentity = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(value)

/** Read and validate the versioned preference snapshot without modifying it. */
export async function readChatExecutionRecords(file: string): Promise<Record<string, ChatExecutionRecord>> {
  try {
    const document = JSON.parse(await readFile(file, 'utf8')) as {
      schema: string
      records: Record<string, ChatExecutionRecord>
    }
    if (document.schema !== 'cordisx.chat-execution-preferences/v1' || !document.records) {
      throw new Error('INVALID_EXECUTION_STORE')
    }
    for (const record of Object.values(document.records)) {
      if (
        !executionIdentity(record.hostId) || !executionIdentity(record.threadId)
        || !Number.isSafeInteger(record.revision)
      ) {
        throw new Error('INVALID_EXECUTION_STORE')
      }
      parseChatExecutionSettings(record.capturedDefaults)
      if (record.override) parseChatExecutionSettings(record.override)
      if (record.pendingCreation) parseChatExecutionSettings(record.pendingCreation)
      if (record.submittedSettings) parseChatExecutionSettings(record.submittedSettings)
      if (
        record.verifiedAppliedRevision !== undefined && (!Number.isSafeInteger(record.verifiedAppliedRevision)
          || record.verifiedAppliedRevision < 0 || record.verifiedAppliedRevision > record.revision)
      ) throw new Error('INVALID_EXECUTION_STORE')
      if (record.nativeObservationUnknown !== undefined && typeof record.nativeObservationUnknown !== 'boolean') {
        throw new Error('INVALID_EXECUTION_STORE')
      }
      if (
        record.nativeObservationFields !== undefined && (!Array.isArray(record.nativeObservationFields)
          || record.nativeObservationFields.some(field =>
            ![
              'sandbox',
              'approvalPolicy',
              'reasoningEffort',
              'workMode',
              'model',
              'modelProvider',
              'cwd',
              'serviceTier',
              'approvalsReviewer',
            ].includes(field)
          ))
      ) throw new Error('INVALID_EXECUTION_STORE')
      if (record.nativeObservationUnknown === true !== Boolean(record.nativeObservationFields?.length)) {
        throw new Error('INVALID_EXECUTION_STORE')
      }
    }
    return document.records
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return {}
  }
}
