import { readThreadSendJournal } from '../diagnostics/send-journal.js'
import type { CordisXCliRuntime } from './run-runtime.js'

export async function outputThreadSendLogs(
  directory: string,
  threadId: string,
  runtime: CordisXCliRuntime,
  json: boolean,
): Promise<void> {
  const result = await readThreadSendJournal(directory, threadId)
  const stdout = runtime.stdout ?? console.log
  if (json) {
    stdout(JSON.stringify(result))
    return
  }
  for (const event of result.events) stdout(JSON.stringify(event))
  if (result.events.length === 0) stdout('[cordisx] No retained send diagnostics for this conversation')
  if (result.evidenceGap) stdout('[cordisx] diagnostic-evidence-gap: some send records may be unavailable')
  if (result.truncated) stdout('[cordisx] diagnostic-evidence-gap: send log view reached its read bound')
}
