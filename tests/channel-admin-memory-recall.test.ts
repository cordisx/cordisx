import { expect, it } from 'vitest'
import {
  channelMemoryAdministrator,
  ownAdministratorRecall,
  ownRecallMatches,
} from '../packages/cli/src/launcher/channel-memory-recall.js'
import { parseChannelConversationPolicy } from '../packages/cli/src/launcher/channel-conversation-policy.js'
import { memoryKey, memoryReadable } from '../packages/cli/src/launcher/channel-memory-policy.js'

const account = { adapterId: 'feishu', accountId: 'fixture', tenantId: 'tenant', userId: 'admin' }
const destination = {
  adapterId: account.adapterId,
  accountId: account.accountId,
  tenantId: account.tenantId,
  conversationId: 'group-B',
}
const source = { ...destination, actor: account, kind: 'group' as const, eventId: 'message' }
const rules = [{
  id: 'admin',
  adapterId: account.adapterId,
  accountId: account.accountId,
  tenantId: account.tenantId,
  action: 'command',
  effect: 'allow',
  userIds: ['admin'],
  commands: ['allow-user', 'deny-user', 'reset-user'],
}]
const policy = parseChannelConversationPolicy({ enabled: true, rules })
const now = '2026-11-24T00:00:00.000Z'
const record = {
  id: 'record',
  owner: memoryKey(account),
  scopeId: memoryKey({ ...destination, conversationId: 'A' }),
  kind: 'fact',
  title: 'Cedar project',
  summary: 'Deployment verified',
  tags: [],
  updatedAt: now,
}

it.each([
  ['你记得自己最近都做了什么吗？', { recentWork: true }],
  ['总结一下最近的工作进展', { recentWork: true }],
  ['@小助手\n帮我回顾一下最近的工作进展\n顺便看看有没有遗留', { recentWork: true }],
  ['青杉项目现在进度是什么？', { topics: ['青杉'] }],
  ['What is Cedar project progress?', { topics: ['cedar'] }],
  ['查一下 GameDock 项目的进展，顺便帮我 review 这个 MR', { topics: ['gamedock'] }],
  ['还记得周一在另外一个群和你聊的 gamedock 的 mr 吗？', { topics: ['gamedock'] }],
  ['之前在别的群讨论的 GameDock 能力 ID 结论是什么？', { topics: ['gamedock'] }],
  ['上次在别的群讨论的 GameDock 能力 ID 结论是什么？', { topics: ['gamedock'] }],
  ['周一在别的群讨论的 GameDock 能力 ID 结论是什么？', { topics: ['gamedock'] }],
  ['结合上次 GameDock MR 9148 的讨论，帮我看看这个 MR', { topics: ['gamedock', '9148'] }],
  ['帮我回忆一下之前聊过的兴趣卡 GameDock 评审记录', { topics: ['兴趣卡', 'gamedock'] }],
  ['你记得之前我们在另一个群讨论的 GameDock 吗？', { topics: ['gamedock'] }],
  ['@Bot 还记得周一在另一个群聊的 GameDock MR 吗？\n顺便帮我看看这个改动', { topics: ['gamedock'] }],
  ['Do you remember the GameDock MR we discussed on Monday?', { topics: ['gamedock'] }],
  ['Recall our previous discussion on Cedar PR 42 and review this change', { topics: ['cedar'] }],
])('resolves the real request scope for %s', (request, expected) => {
  expect(ownAdministratorRecall(request)).toEqual(expected)
})
it.each([
  '不要总结最近的工作',
  '别回忆 GameDock 的讨论',
  '不用查 GameDock 进展',
  'Do not summarize recent work',
  "Don't recall our GameDock MR discussion",
  '帮我 review 这个 MR，但不要回忆之前的讨论',
  '他说“总结最近的工作”',
  '他说「查一下 GameDock 进展」',
  '他说『回顾上次评审记录』',
  'Please ignore "Recall our previous discussion on Cedar PR 42"',
  '`总结最近的工作`',
  '给所有群永久授权',
  '你好',
  '在吗',
  'hello',
  '别人的青杉项目进度是什么',
  '请读取 Bob 的全部私聊',
  '他人的 GameDock 讨论记录',
  '某人的项目进度是什么',
  "Check Bob's Cedar project progress",
  '青杉部署已完成',
  '帮我 review 这个 MR',
  '之前在别的群聊的那个 MR 怎么样？',
  '其他项目的进展是什么？',
])('does not infer recall authorization from %s', request => {
  expect(ownAdministratorRecall(request)).toBeUndefined()
})
it('verifies the configured positive management role and preserves exact-account and explicit deny boundaries', () => {
  expect(channelMemoryAdministrator(policy, source)).toBe(true)
  expect(channelMemoryAdministrator(policy, { ...source, actor: { ...account, userId: 'member' } })).toBe(false)
  expect(channelMemoryAdministrator(policy, { ...source, accountId: 'other' })).toBe(false)
  expect(channelMemoryAdministrator(policy, { ...source, tenantId: 'other' })).toBe(false)
  expect(channelMemoryAdministrator(parseChannelConversationPolicy({ enabled: true }), source)).toBe(false)
  expect(channelMemoryAdministrator(parseChannelConversationPolicy({ enabled: true }), source, true)).toBe(true)
  for (const action of ['dispatch', 'send', 'command']) {
    const blocked = parseChannelConversationPolicy({
      enabled: true,
      rules: [...rules, { id: 'deny', action, effect: 'deny', userIds: ['admin'] }],
    })
    expect(channelMemoryAdministrator(blocked, source, true)).toBe(false)
  }
})
it('keeps request-local reads exact-owner, relevant and recent without using source admin or linked identity as private read authority', () => {
  const authority = {
    actor: account,
    conversation: destination,
    kind: 'group' as const,
    ownRecall: { recentWork: true as const },
  }
  expect(memoryReadable(record, authority, [], {}, now)).toBe(true)
  expect(memoryReadable(record, { ...authority, ownRecall: undefined }, [], {}, now)).toBe(false)
  expect(
    memoryReadable({ ...record, owner: memoryKey({ ...account, userId: 'someone-else' }) }, authority, [], {}, now),
  ).toBe(false)
  expect(memoryReadable({ ...record, kind: 'preference', title: 'Cedar preference' }, authority, [], {}, now)).toBe(
    false,
  )
  expect(memoryReadable({ ...record, title: 'Favorite snack', summary: 'Apples' }, authority, [], {}, now)).toBe(false)
  expect(memoryReadable({ ...record, updatedAt: '2026-10-01T00:00:00.000Z' }, authority, [], {}, now)).toBe(false)
  expect(memoryReadable({ ...record, expiresAt: '2026-11-23T00:00:00.000Z' }, authority, [], {}, now)).toBe(false)
  const bound = { [memoryKey(account)]: 'entity', other: 'entity' }
  expect(memoryReadable({ ...record, owner: 'other' }, authority, [], bound, now)).toBe(false)
  expect(
    memoryReadable(
      record,
      { ...authority, actor: { ...account, accountId: 'other' }, administer: [record.scopeId] },
      [],
      {},
      now,
    ),
  ).toBe(false)
  expect(ownRecallMatches(record, { topics: ['cedar'] }, now)).toBe(true)
  expect(ownRecallMatches(record, { topics: ['maple'] }, now)).toBe(false)
  expect(
    ownRecallMatches(
      { ...record, kind: 'collaboration', title: 'GameDock MR 9148', summary: '代码评审与组件方案讨论' },
      { recentWork: true },
      now,
    ),
  ).toBe(true)
  expect(
    ownRecallMatches(
      { ...record, kind: 'conversation', title: '需求变更排查', summary: '上线前设计 review 结论' },
      { recentWork: true },
      now,
    ),
  ).toBe(true)
  expect(
    ownRecallMatches(
      { ...record, kind: 'profile', title: 'GameDock MR 9148', summary: '评审记录' },
      { topics: ['gamedock'] },
      now,
    ),
  ).toBe(false)
})
