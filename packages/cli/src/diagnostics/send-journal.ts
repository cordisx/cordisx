import path from 'node:path'
import { type DiagnosticEvent, diagnosticRef, type DiagnosticSink } from './context.js'
import { JOURNAL_RETENTION_MS, LocalJournal, readJournal } from './journal.js'

export { journalDirectory } from './journal.js'

export const SEND_JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export const SEND_JOURNAL_DISK_BYTES = 256 * 1024 * 1024
const SEND_EVENTS = new Set([
  'send-stage',
  'delegated-send-stage',
  'model-send-stage',
  'model-queued',
  'model-issued',
  'model-accepted',
  'model-first-event',
  'model-first-content',
  'model-completed',
  'model-failed',
  'model-cancelled',
  'model-cancel-requested',
  'model-error',
  'model-evidence-gap',
])

/** Retain only conversation-associated send evidence beyond the general launch journal. */
export class SendJournal implements DiagnosticSink {
  readonly general: LocalJournal
  readonly sends: LocalJournal
  constructor(options: { directory: string; version: string; launchId: string }) {
    this.general = new LocalJournal(options)
    this.sends = new LocalJournal({
      ...options,
      directory: path.join(options.directory, 'sends'),
      retentionMs: SEND_JOURNAL_RETENTION_MS,
      diskBytes: SEND_JOURNAL_DISK_BYTES,
    })
  }
  emit(event: DiagnosticEvent): void {
    this.general.emit(event)
    if (
      event.event === 'runtime-generation' || event.event === 'supervisor-generation'
      || event.event === 'model-evidence-gap' && event.threadRef === undefined
    ) this.sends.emit(event)
    if (
      typeof event.threadRef === 'string' && /^[a-f0-9]{20}$/u.test(event.threadRef) && SEND_EVENTS.has(event.event)
    ) {
      this.sends.emit(event)
    }
  }
  async close(): Promise<void> {
    await Promise.all([this.general.close(), this.sends.close()])
  }
}

/** Read this conversation's recent send evidence, including older general-journal records. */
export async function readThreadSendJournal(directory: string, threadId: string, now = Date.now()) {
  const threadRef = diagnosticRef(threadId)
  const read = (target: string, from: number) =>
    readJournal(target, { from, until: now, maxBytes: 512 * 1024, maxEvents: 2000, threadRef })
  const [retained, historical, gaps] = await Promise.all([
    read(path.join(directory, 'sends'), now - SEND_JOURNAL_RETENTION_MS),
    read(directory, now - JOURNAL_RETENTION_MS),
    readJournal(path.join(directory, 'sends'), {
      from: now - SEND_JOURNAL_RETENTION_MS,
      until: now,
      maxBytes: 64 * 1024,
      maxEvents: 256,
      events: ['model-evidence-gap', 'evidence-gap', 'diagnostic-evidence-gap'],
    }),
  ])
  const parse = (text: string): Record<string, unknown>[] =>
    text.split('\n').filter(Boolean).map(line => JSON.parse(line))
  const recent = parse(retained.text)
  const recentRequests = new Set(recent.map(event => event.requestRef).filter(value => typeof value === 'string'))
  const older = parse(historical.text).filter(event =>
    SEND_EVENTS.has(String(event.event))
    && (typeof event.requestRef !== 'string' || !recentRequests.has(event.requestRef))
  )
  const events = [...older, ...recent].sort((a, b) => Number(a.at) - Number(b.at))
  return {
    threadRef,
    retentionDays: 30,
    evidenceGap: gaps.text !== '' || gaps.truncated,
    truncated: retained.truncated || historical.truncated,
    events,
  }
}
