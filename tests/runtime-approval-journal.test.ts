import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { RuntimeApprovalJournal } from '../packages/cli/src/cli/runtime-approval-journal.js'
import { ServiceApprovalRegistry } from '../packages/cli/src/launcher/service-approval-registry.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { channelExternalTaskAuthority } from '../packages/cli/src/launcher/channel-external-platform.js'

it('retains the confirmed Channel decision without storing command or message content', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-approval-journal-'))
  const journal = new RuntimeApprovalJournal({ homeDir, profileId: 'default' })
  const registry = new ServiceApprovalRegistry(journal), controller = new AbortController()
  const sessions = new ChannelNativeSessions({
    bridge: () => undefined,
    cwd: '/tmp',
    nativeRequest: async () => ({}),
    external: { config: async () => ({}) as never, env: {} },
    answerChannelApproval: async input => await registry.answerChannel(input, () => true),
  })
  let reference = ''
  sessions.approvalEvents(event => {
    if (event.event === 'requested') reference = String(event.reference)
    registry.observe(event, async value => await sessions.answerApproval(value))
  })
  sessions.attachChannelStore({} as never)
  const acp = channelExternalTaskAuthority(sessions)!.sessions.approvals
  try {
    const outcome = acp.request('task', 'turn', {
      sessionId: 'private-native-session',
      toolCall: { toolCallId: 'tool', title: 'secret task contents' },
      options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }],
    }, controller.signal)
    const request = { reference, requestId: reference, threadId: 'task', turnId: 'turn', itemId: 'tool' }
    expect(await sessions.answerApproval({ ...request, itemId: 'wrong', decision: 'accept' }, 'channel'))
      .toEqual({ status: 'expired' })
    // Unsupported decisions never consume the pending request, even after a durable intent.
    expect(await sessions.answerApproval({ ...request, decision: 'decline' }, 'channel'))
      .toEqual({ status: 'unsupported' })
    expect(await sessions.answerApproval({ ...request, decision: 'accept' }, 'channel'))
      .toEqual({ status: 'submitted' })
    expect(await outcome).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    acp.observed('task', 'turn', 'tool')
    await vi.waitFor(async () =>
      expect(await journal.recent()).toMatchObject([
        { threadId: 'task', state: 'resolved', source: 'channel', decision: 'accept' },
      ])
    )
    const reloaded = new ServiceApprovalRegistry(new RuntimeApprovalJournal({ homeDir, profileId: 'default' }))
    expect(await reloaded.history()).toMatchObject([{ state: 'resolved', source: 'channel', decision: 'accept' }])
    await reloaded.close()
    const directory = path.join(homeDir, 'state', 'profiles', 'default', 'runtime-approvals')
    const content = (await Promise.all((await readdir(directory)).map(name =>
      readFile(path.join(directory, name), 'utf8')
    )))
      .join('\n')
    expect(content).not.toContain('secret task contents')
    expect(content).not.toContain('private-native-session')
  } finally {
    controller.abort()
    await sessions.close()
    await registry.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('records unconfirmed writes as unknown and never dispatches when audit preparation fails', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-approval-journal-'))
  const journal = new RuntimeApprovalJournal({ homeDir, profileId: 'default' })
  const registry = new ServiceApprovalRegistry(journal)
  const request = {
    event: 'requested',
    reference: 'request',
    requestId: 1,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'task', turnId: 'turn', itemId: 'item', command: 'private command' },
  }
  try {
    registry.observe(request, async () => {
      throw new Error('HEADLESS_APPROVAL_WRITE_UNCONFIRMED')
    })
    const [item] = registry.list('task')
    expect(
      await registry.answer({
        id: item!.id,
        threadId: 'task',
        source: 'web',
        decision: 'accept',
        current: () => true,
      }),
    ).toEqual({ status: 'unknown' })
    const reloaded = new ServiceApprovalRegistry(journal)
    expect(await reloaded.history()).toMatchObject([
      { state: 'unknown', source: 'web', decision: 'accept' },
    ])
    await reloaded.close()
    const respond = vi.fn(async () => ({ status: 'submitted' }))
    const unavailable = new ServiceApprovalRegistry({
      begin: async () => {
        throw new Error('disk unavailable')
      },
      recent: async () => [],
    })
    unavailable.observe(request, respond)
    const [pending] = unavailable.list('task')
    expect(
      await unavailable.answer({
        id: pending!.id,
        threadId: 'task',
        source: 'codex',
        decision: 'accept',
        current: () => true,
      }),
    ).toEqual({ status: 'unavailable' })
    expect(respond).not.toHaveBeenCalled()
    await unavailable.close()
  } finally {
    await registry.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})
