import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { inspectNativeQueueWire } from '../packages/cli/assets/launcher/native-queue-wire.mjs'
import { prepareNativeQueueBinding } from '../packages/cli/src/renderer/native-queue-bind-prepare.js'
import { fixture, scope, threadId } from './fixtures/native-queue-authority.js'

let testRoot: string | undefined
afterEach(async () => {
  if (!process.env.CORDISX_PRESERVED_TEST_ROOT && testRoot) await rm(testRoot, { recursive: true, force: true })
})

it('reserves a same-turn follow-up when Desktop adds its native clock context', async () => {
  const base = process.env.CORDISX_PRESERVED_TEST_ROOT ?? os.tmpdir()
  const root = await mkdtemp(path.join(base, 'steer-clock-'))
  testRoot = root
  const { state, create } = fixture(() => path.join(root, 'queue'))
  state.thread.idle = false
  state.thread.activeTurnId = 'turn-a'
  const authority = create()
  const originalContext = { page: { kind: 'untrusted', value: 'synthetic page' } }
  const input = {
    threadId,
    queueId: 'row-a',
    text: 'synthetic',
    context: { prompt: 'synthetic', __cordisxQueueKind: 'steer', additionalContext: originalContext },
    admission: 'unused',
  }
  const row = await prepareNativeQueueBinding(input)
  expect(row).toBeDefined()
  if (!row) throw new Error('Missing synthetic row')
  const { admission } = await authority.prepare(scope, {
    kind: 'steer',
    threadId,
    textDigest: row.textDigest,
    payloadDigest: row.payloadDigest,
  })
  const { ticket } = await authority.bind(
    scope,
    admission,
    threadId,
    input.queueId,
    row.payloadDigest,
    row.textDigest,
    row.contextDigest,
  )
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
  const clock = {
    kind: 'application',
    value:
      `<timezone>UTC</timezone>\n<current_date>${date}</current_date>\nUse this client time context for user-facing dates, times, and schedules instead of the execution host's timezone and current date.`,
  }
  const wire = inspectNativeQueueWire({
    id: 'request-a',
    method: 'turn/steer',
    params: {
      threadId,
      clientUserMessageId: input.queueId,
      expectedTurnId: 'turn-a',
      input: [{ type: 'text', text: 'synthetic', text_elements: [] }],
      responsesapiClientMetadata: { 'cordisx.queue_intent': ticket },
      additionalContext: { ...originalContext, codex_apps_client_time_context: clock },
    },
  })
  expect(wire.marked).toBe(true)
  if (!wire.marked) throw new Error('Missing queue marker')
  const request = {
    ticket,
    threadId,
    queueId: input.queueId,
    requestId: 'request-a',
    kind: 'steer' as const,
    expectedTurnId: 'turn-a',
    payloadDigest: wire.payloadDigest,
    contextDigest: wire.contextDigest,
  }
  await expect(authority.reserve({ ...request, expectedTurnId: 'different-turn' })).rejects.toThrow()
  await expect(authority.reserve(request)).resolves.toHaveProperty('selection.threadId', threadId)
  await expect(authority.authorize(request.requestId)).resolves.toBe(true)
  await authority.complete(request.requestId)
  await authority.close()
})
