import { expect, it } from 'vitest'
import { HeadlessSessionEvents } from '../packages/cli/src/launcher/headless-session-events.js'

it('routes only owned child requests and reports submission without claiming native acknowledgement', async () => {
  const events = new HeadlessSessionEvents()
  try {
    const owned = async (thread: string) => thread === 'child'
    expect(await events.request('item/tool/requestUserInput', { threadId: 'other', turnId: 'turn' }, 1, owned))
      .toEqual({ handled: false })
    const request = await events.request(
      'item/tool/requestUserInput',
      {
        threadId: 'child',
        turnId: 'turn',
        questions: [{ id: 'question', question: 'Continue?' }],
        secretExtension: 'not exposed',
      },
      2,
      owned,
    )
    expect(request.handled).toBe(true)
    if (!request.handled) throw new Error('expected child request')
    const [pending] = events.events.listRequests('child')
    expect(pending).toMatchObject({ method: 'item/tool/requestUserInput', threadId: 'child' })
    expect(pending!.params).not.toHaveProperty('secretExtension')
    expect(await events.events.respond(pending!, { answers: { fabricated: { answers: ['yes'] } } }))
      .toMatchObject({ status: 'rejected', reason: 'invalid-request-result' })
    expect(await events.events.respond(pending!, { answers: { question: { answers: ['yes'] } } }))
      .toEqual({ status: 'submitted' })
    expect(await request.result).toEqual({ answers: { question: { answers: ['yes'] } } })
    expect(events.events.listRequests('child')).toEqual([])
  } finally {
    events.close()
  }
})

it('limits events to the shared native projection', async () => {
  const events = new HeadlessSessionEvents()
  try {
    events.notification('turn/started', {
      threadId: 'child',
      turn: { id: 'turn', status: 'inProgress', secretExtension: 'not exposed' },
      secretExtension: 'not exposed',
    })
    events.notification('custom/unknown', { threadId: 'child', secretExtension: 'not exposed' })
    const watched = await events.events.watch('child', undefined, 20, 0)
    expect(watched).toMatchObject({ status: 'observed', events: [{ method: 'turn/started' }] })
    expect(JSON.stringify(watched)).not.toContain('secretExtension')
    expect(events.events.turnStatus('child')).toEqual({ turnId: 'turn', status: 'inProgress' })
  } finally {
    events.close()
  }
})

it('expires child requests when their turn finishes', async () => {
  const events = new HeadlessSessionEvents()
  try {
    const request = await events.request(
      'item/commandExecution/requestApproval',
      { threadId: 'child', turnId: 'turn' },
      1,
      async () => true,
    )
    if (!request.handled) throw new Error('expected child request')
    const rejected = expect(request.result).rejects.toThrow('HEADLESS_SESSION_REQUEST_EXPIRED')
    events.notification('turn/completed', { threadId: 'child', turn: { id: 'turn' } })
    await rejected
    expect(events.events.listRequests('child')).toEqual([])
  } finally {
    events.close()
  }
})

it('expires old requests and cursors when the owned backend disconnects', async () => {
  const events = new HeadlessSessionEvents()
  try {
    const request = await events.request(
      'item/commandExecution/requestApproval',
      { threadId: 'child', turnId: 'turn' },
      1,
      async () => true,
    )
    if (!request.handled) throw new Error('expected child request')
    const [pending] = events.events.listRequests('child')
    const before = await events.events.watch('child', undefined, 20, 0)
    if (before.status !== 'observed') throw new Error('expected session observation')
    const rejected = expect(request.result).rejects.toThrow('HEADLESS_SESSION_CLOSED')
    events.disconnected()
    await rejected
    expect(events.events.listRequests('child')).toEqual([])
    expect(await events.events.respond(pending!, { decision: 'accept' })).toEqual({ status: 'expired' })
    expect(await events.events.watch('child', before.nextCursor, 20, 0)).toMatchObject({ gap: true })
  } finally {
    events.close()
  }
})

it.each([true, false])('rejects an old request after disconnect during ownership lookup (%s)', async isOwned => {
  const events = new HeadlessSessionEvents()
  try {
    let resolveOwned!: (owned: boolean) => void
    const owned = new Promise<boolean>(resolve => resolveOwned = resolve)
    const request = events.request(
      'item/commandExecution/requestApproval',
      { threadId: 'child', turnId: 'turn' },
      1,
      async () => await owned,
    )
    events.disconnected()
    resolveOwned(isOwned)
    await expect(request).rejects.toThrow('HEADLESS_SESSION_REQUEST_UNAVAILABLE')
    expect(events.events.listRequests('child')).toEqual([])
    expect(events.events.requestsComplete('child')).toBe(true)
  } finally {
    events.close()
  }
})
