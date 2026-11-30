import { expect, it, vi } from 'vitest'
import { ChannelAcpApprovals } from '../packages/cli/src/launcher/channel-acp-approvals.js'
import {
  createServiceApprovalObserver,
  ServiceApprovalRegistry,
} from '../packages/cli/src/launcher/service-approval-registry.js'
import { dispatchChannelApproval } from '../packages/cli/src/launcher/channel-native-approval-dispatch.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { channelExternalTaskAuthority } from '../packages/cli/src/launcher/channel-external-platform.js'

it('keeps repeated native references separate across backend generations', async () => {
  const registry = new ServiceApprovalRegistry()
  const first = vi.fn(async () => ({ status: 'submitted' }))
  const second = vi.fn(async () => ({ status: 'submitted' }))
  const observeFirst = createServiceApprovalObserver(registry, first)
  const observeSecond = createServiceApprovalObserver(registry, second)
  const request = {
    event: 'requested',
    reference: 'approval-1',
    requestId: 1,
    method: 'item/fileChange/requestApproval',
    params: { threadId: 'task', turnId: 'turn', itemId: 'item', grantRoot: '/project' },
  }
  observeFirst(request)
  observeFirst({ event: 'cancelled', reference: 'approval-1' })
  observeSecond(request)
  const items = registry.list('task')
  expect(items).toHaveLength(2)
  expect(items[1]).toMatchObject({ state: 'pending', summary: expect.stringContaining('/project') })
  expect(
    await registry.answer({
      id: items[1]!.id,
      threadId: 'task',
      source: 'web',
      decision: 'accept',
      current: () => true,
    }),
  ).toEqual({ status: 'submitted' })
  expect(first).not.toHaveBeenCalled()
  expect(second).toHaveBeenCalledWith(expect.objectContaining({ reference: 'approval-1' }))
  registry.close()
})

it('delivers approvals to a service observer registered before the ACP runtime attaches', async () => {
  const registry = new ServiceApprovalRegistry(), controller = new AbortController()
  const sessions = new ChannelNativeSessions({
    bridge: () => undefined,
    cwd: '/tmp',
    nativeRequest: async () => ({}),
    external: { config: async () => ({}) as never, env: {} },
  })
  sessions.approvalEvents(event => registry.observe(event, input => sessions.answerApproval(input)))
  sessions.attachChannelStore({} as never)
  const acp = channelExternalTaskAuthority(sessions)!.sessions.approvals
  const outcome = acp.request('session', 'turn', {
    sessionId: 'private-native-session',
    toolCall: { toolCallId: 'tool' },
    options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }],
  }, controller.signal)
  const [request] = registry.list('session')
  expect(request).toMatchObject({ state: 'pending' })
  expect(
    await registry.answer({
      id: request!.id,
      threadId: 'session',
      source: 'codex',
      decision: 'accept',
      current: () => true,
    }),
  ).toEqual({ status: 'submitted' })
  expect(await outcome).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
  acp.observed('session', 'turn', 'tool')
  expect(registry.list('session')[0]).toMatchObject({ state: 'resolved', source: 'codex' })
  await sessions.close()
  registry.close()
})

it('keeps an ACP approval pending until its exact runtime confirms it', async () => {
  const acp = new ChannelAcpApprovals(), registry = new ServiceApprovalRegistry(), controller = new AbortController()
  acp.subscribe(event => registry.observe(event, async input => acp.answer(input)))
  const outcome = acp.request('service-session', 'turn-1', {
    sessionId: 'private-native-session',
    toolCall: { toolCallId: 'tool-1', title: 'Run task' },
    options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }],
  }, controller.signal)
  const [pending] = registry.list('service-session')
  expect(pending).toMatchObject({ state: 'pending', sessionApproval: false })
  expect(JSON.stringify(pending)).not.toContain('private-native-session')
  const action = { id: pending!.id, threadId: 'service-session', source: 'web' as const, current: () => true }
  expect(await registry.answer({ ...action, threadId: 'other', decision: 'accept' })).toEqual({ status: 'expired' })
  expect(await registry.answer({ ...action, decision: 'acceptForSession' })).toEqual({ status: 'unsupported' })
  expect(await registry.answer({ ...action, decision: 'accept' })).toEqual({ status: 'submitted' })
  expect(await outcome).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
  expect(registry.list('service-session')[0]).toMatchObject({ state: 'submitted', source: 'web' })
  expect(await registry.answer({ ...action, decision: 'accept' })).toEqual({ status: 'expired' })
  acp.observed('service-session', 'turn-1', 'tool-1')
  expect(registry.list('service-session')[0]).toMatchObject({ state: 'resolved', source: 'web' })
  registry.close()
  acp.dispose()
})

it('retains an unknown native result and never repeats an unconfirmed approval', async () => {
  const registry = new ServiceApprovalRegistry()
  const respond = vi.fn(async () => {
    throw new Error('HEADLESS_APPROVAL_WRITE_UNCONFIRMED')
  })
  registry.observe({
    event: 'requested',
    reference: 'native-request',
    requestId: 1,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'thread', turnId: 'turn', itemId: 'item', command: 'TOKEN=secret fixture' },
  }, respond)
  const [item] = registry.list('thread')
  expect(item!.summary).not.toContain('secret')
  const action = {
    id: item!.id,
    threadId: 'thread',
    source: 'codex' as const,
    decision: 'accept' as const,
    current: () => true,
  }
  expect(await registry.answer(action)).toEqual({ status: 'unknown' })
  expect(registry.list('thread')[0]).toMatchObject({ state: 'unknown', source: 'codex' })
  expect(await registry.answer(action)).toEqual({ status: 'expired' })
  expect(respond).toHaveBeenCalledOnce()
  registry.observe({ event: 'resolved', reference: 'native-request' }, respond)
  expect(registry.list('thread')[0]).toMatchObject({ state: 'resolved', source: 'codex' })
  registry.close()
})

it('records Channel as the source only after the runtime accepts its exact decision', async () => {
  const acp = new ChannelAcpApprovals(), registry = new ServiceApprovalRegistry(), controller = new AbortController()
  let reference = ''
  acp.subscribe(event => {
    if (event.event === 'requested') reference = String(event.reference)
    registry.observe(event, async input => acp.answer(input))
  })
  const outcome = acp.request('session', 'turn', {
    sessionId: 'native',
    toolCall: { toolCallId: 'tool' },
    options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }],
  }, controller.signal)
  const request = {
    reference,
    requestId: reference,
    threadId: 'session',
    turnId: 'turn',
    itemId: 'tool',
    decision: 'accept',
  }
  const record = (id: string, source: 'channel', decision: 'accept' | 'acceptForSession' | 'decline') =>
    registry.recordSource(id, source, decision)
  expect(await dispatchChannelApproval({ ...request, itemId: 'wrong' }, 'channel', acp, undefined, record))
    .toEqual({ status: 'expired' })
  expect(registry.list('session')[0]).not.toHaveProperty('source')
  expect(await dispatchChannelApproval(request, 'channel', acp, undefined, record)).toEqual({ status: 'submitted' })
  expect(registry.list('session')[0]).toMatchObject({ state: 'submitted', source: 'channel', decision: 'accept' })
  await outcome
  registry.close()
  acp.dispose()
})

it('preserves the winning source when Channel and another client race to answer', async () => {
  const acp = new ChannelAcpApprovals(), registry = new ServiceApprovalRegistry(), controller = new AbortController()
  let reference = '', release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  acp.subscribe(event => {
    if (event.event === 'requested') reference = String(event.reference)
    registry.observe(event, async input => {
      await gate
      return acp.answer(input)
    })
  })
  const outcome = acp.request('session', 'turn', {
    sessionId: 'native',
    toolCall: { toolCallId: 'tool' },
    options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }],
  }, controller.signal)
  const [pending] = registry.list('session')
  const web = registry.answer({
    id: pending!.id,
    threadId: 'session',
    decision: 'accept',
    source: 'web',
    current: () => true,
  })
  const request = {
    reference,
    requestId: reference,
    threadId: 'session',
    turnId: 'turn',
    itemId: 'tool',
    decision: 'accept',
  }
  expect(
    await dispatchChannelApproval(
      request,
      'channel',
      acp,
      undefined,
      (id, source, decision) => registry.recordSource(id, source, decision),
    ),
  ).toEqual({ status: 'submitted' })
  release()
  expect(await web).toEqual({ status: 'expired' })
  expect(registry.list('session')[0]).toMatchObject({ state: 'submitted', source: 'channel', decision: 'accept' })
  await outcome
  registry.close()
  acp.dispose()
})
