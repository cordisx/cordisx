import { mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { diagnosticRef } from './context.js'
import { JOURNAL_RETENTION_MS, maintainJournal } from './journal.js'
import { readThreadSendJournal, SEND_JOURNAL_RETENTION_MS, SendJournal } from './send-journal.js'

it('retains bounded private send evidence by conversation beyond the general journal', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-send-journal-'))
  try {
    const now = Date.now(), threadRef = diagnosticRef('private-thread'), other = diagnosticRef('other-thread')
    const journal = new SendJournal({ directory: root, version: 'test', launchId: 'launch' })
    journal.emit({ event: 'runtime-generation', hostVersion: '1.2.3', generation: 'safe-generation' })
    journal.emit({
      event: 'send-stage',
      threadRef,
      requestRef: 'request-one',
      phase: 'composer-submit',
      state: 'ready',
      elapsedMs: 200,
      body: 'SECRET_MESSAGE',
      token: 'SECRET_TOKEN',
    })
    journal.emit({ event: 'model-issued', threadRef, requestRef: 'request-one', elapsedMs: 500 })
    journal.emit({ event: 'model-issued', threadRef: other, requestRef: 'other-request', elapsedMs: 100 })
    journal.emit({ event: 'other-event', threadRef, requestRef: 'other', body: 'SECRET_OTHER' })
    await journal.close()
    const result = await readThreadSendJournal(root, 'private-thread', Date.now() + 1)
    expect(result.events.map(event => event.event)).toEqual(['send-stage', 'model-issued'])
    expect(result.events.every(event => event.hostVersion === '1.2.3')).toBe(true)
    expect(JSON.stringify(result)).not.toMatch(/SECRET|private-thread|other-request/u)
    expect(result.truncated).toBe(false)
    expect(result.evidenceGap).toBe(false)
    await maintainJournal(root, now + JOURNAL_RETENTION_MS + 10_000)
    await maintainJournal(path.join(root, 'sends'), now + JOURNAL_RETENTION_MS + 10_000, SEND_JOURNAL_RETENTION_MS)
    const later = await readThreadSendJournal(root, 'private-thread', now + JOURNAL_RETENTION_MS + 10_000)
    expect(later.events.map(event => event.event)).toEqual(['send-stage', 'model-issued'])
    await maintainJournal(path.join(root, 'sends'), now + SEND_JOURNAL_RETENTION_MS + 10_000, SEND_JOURNAL_RETENTION_MS)
    expect(await readdir(path.join(root, 'sends'))).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('reports a shared diagnostic collection gap when reading a conversation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-send-gap-'))
  try {
    const journal = new SendJournal({ directory: root, version: 'test', launchId: 'launch' })
    journal.emit({ event: 'model-evidence-gap', reason: 'control-backpressure', dropped: 2 })
    await journal.close()
    const result = await readThreadSendJournal(root, 'any-thread', Date.now() + 1)
    expect(result.evidenceGap).toBe(true)
    expect(result.events).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
