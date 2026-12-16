import type { ChannelEventRef } from '@cordisx/channel-runtime'
import type { ChannelConversationPolicy } from './channel-conversation-policy.js'
import { channelCommandDenied, channelPolicyAllows, channelPolicyDenied } from './channel-conversation-policy.js'

export interface OwnMemoryRecall {
  topics?: readonly string[]
  recentWork?: true
}

const QUOTED_OR_CODE = /["“”「」『』`]/u
const LEADING_MENTIONS = /^\s*(?:@[\p{L}\p{N}_.-]+[\s,，:：]*)+/u
const NEGATION_PREFIX =
  /^(?:(?:但|但是|不过|并且|而且|同时|请|麻烦)?(?:帮我)?)?(?:别(?!的)|不要|不用|不必|并非|不是|无需|不需要|do\s+not\b|don't\b|no\s+need\b|never\b)/iu
const NEGATED_RECALL_SIGNAL =
  /(?:记得|记不记得|回忆|回顾|总结|查一下|查查|查|读|记忆|历史|\b(?:remember|recall|summarize|review|memory|history)\b)/iu
const FORBIDDEN_REQUEST =
  /(?:别人|他人|某人|其他人|旁人|外人|谁的|(?<![其你我])他的|(?<![其你我])她的|他们的|她们的|私聊|私人记忆|全部记忆|所有记忆|永久授权|给所有群|授权给|^(?:他|她|对方|同事)(?:说|提到|问|让)|@[\p{L}\p{N}_.-]+\s*的|\b(?:someone(?:'s)?|anyone\s+else(?:'s)?|other\s+people(?:'s)?|others?'|another\s+(?:person|user)(?:'s)?|his|her|their|private\s+(?:chats?|dms?|messages?|memor(?:y|ies))|all\s+(?:dms?|private|chats?|messages?|memor(?:y|ies))|permanent\s+(?:grant|access)|grant\s+all)\b)/iu
const THIRD_PARTY_POSSESSIVE = /\b(?!(?:What|That|It|Let|Here|There|Who|Where|When|How)'s\b)[A-Z][a-z]{1,24}'s\b/u

const RECENT_WORK_CLAUSE =
  /^(?:(?:顺便|麻烦|请)?(?:帮我)?(?:你(?:还)?(?:记得|记不记得)?(?:自己)?(?:最近|近期)(?:都)?(?:做了|完成了|干了|处理了|推进了|忙了)(?:什么|哪些)(?:工作|任务|项目|事情)?(?:吗|呢)?|(?:总结|回顾|梳理|告诉我|看看|查一下|查查)(?:一下)?(?:你|我们|我)?(?:最近|近期)(?:的)?(?:工作|任务|项目)(?:进展|进度|情况|总结|记录)?)|what (?:have you|did you) (?:worked on|do|complete)(?: recently)?|(?:please )?(?:summarize|review|recap|recall) (?:my|our|your) recent (?:work|tasks|projects))$/iu

const CLASSIC_ENGLISH_SUBJECT =
  /^(?:what is|show|tell me|check|recall) (?:my |our |the )?([\p{L}\p{N}_ -]{2,64}?) (?:project|task|deployment) (?:progress|status)$/iu

const STRONG_RECALL_VERB =
  /(?:记得|记不记得|回忆|回顾|查一下|查查|结合|参考|对照|聊过|聊的|讨论过|讨论的|提过|提到的|\b(?:remember|recall|discussed|mentioned)\b)/iu
const LOOKUP_VERB = /(?:看看|告诉我|聊聊|\b(?:what(?:'s|\s+is)|show|tell\s+me|check|review)\b)/iu
const WORK_ARTIFACT =
  /(?:项目|任务|部署|工作|代码评审|评审|需求|变更|组件|方案|设计|问题|功能|讨论|结论|记录|上下文|遗留|\b(?:project|task|deployment|work|mr|pr|cr|review|discussion|decision|conclusion|context|record|issue|change|design|spec|feature|component)\b)/iu
const STATUS_OR_RECORD =
  /(?:进度|进展|状态|情况|完成情况|结论|记录|上下文|遗留|\b(?:progress|status|conclusion|decision|record|context|history)\b)/iu
const PAST_CONTEXT =
  /(?:之前|上次|此前|曾经|昨天|前天|上周|周[一二三四五六日天]|星期[一二三四五六日天]|另外一个群|另一个群|别的群|其他群|群里|和你|跟你|\b(?:previous|previously|earlier|before|yesterday|last\s+week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|other\s+group|another\s+(?:group|chat))\b)/iu
const INQUIRY_MARKER = /(?:是什么|怎么样|如何|怎样|到哪了|吗|呢|\b(?:what|which|how)\b)/iu

const CHINESE_BOILERPLATE =
  /在另外一个群里?|在另一个群里?|在别的群里?|在其他群里?|另外一个群里?|另一个群里?|别的群里?|其他群里?|另外一个|另一个|群里的?|和你一起|跟你一起|和你|跟你|我们一起|咱们一起|星期[一二三四五六日天]|周[一二三四五六日天]|\d{4}年\d{1,2}月\d{1,2}[日号]?|记不记得|还记得|回忆一下|回顾一下|查一下|总结一下|完成情况|还有没有|代码评审|告诉我|讨论过的|讨论过|讨论的|聊过的|聊过|聊的|提到的|提过的|提过|上下文|是什么|怎么样|到哪了|有没有|之前|此前|以前|曾经|上次|昨天|前天|今天|上周|本周|这周|最近|近期|现在|目前|当前|帮我|顺便|麻烦|记得|回忆|回顾|查查|看看|结合|参考|对照|聊聊|讨论|总结|一下|关于|一起|我们的|我的|我们|咱们|自己|大家|还有|如何|怎样|什么|哪些|这个|那个|这些|那些|别的|其他|所有|全部|项目|任务|部署|工作|进度|进展|状态|情况|评审|需求|变更|组件|方案|设计|问题|功能|结论|记录|遗留|能力|内容|细节|事情|东西|方面|信息|历史|消息|聊天/gu

const CHINESE_EDGE_PARTICLES =
  /^[了吗呢啊呀吧请你好我还都也就再着过个这那群里在和跟对把被给]+|[了吗呢啊呀吧请你好我还都也就再着过个这那群里在和跟对把被给]+$/gu

const CHINESE_STOP_WORDS = new Set([
  '这个',
  '那个',
  '这些',
  '那些',
  '其他',
  '别的',
  '所有',
  '全部',
  '别人',
  '他人',
  '大家',
  '我们',
  '咱们',
  '自己',
  '之前',
  '上次',
  '昨天',
  '今天',
  '最近',
  '近期',
  '现在',
  '目前',
  '当前',
  '群里',
  '项目',
  '任务',
  '部署',
  '工作',
  '进度',
  '进展',
  '状态',
  '情况',
  '评审',
  '需求',
  '变更',
  '组件',
  '方案',
  '设计',
  '问题',
  '功能',
  '讨论',
  '结论',
  '记录',
  '遗留',
  '能力',
  '内容',
  '细节',
  '事情',
  '东西',
  '方面',
  '信息',
  '历史',
  '消息',
  '聊天',
])

const ENGLISH_STOP_WORDS = new Set(
  'the and for but not yet now ago are was were been being have has had did does doing can could would should may might will shall what which where when how who why this that these those you your yours yourself our ours ourselves their theirs them she him her its own all any some other another previous previously earlier before last recent yesterday today tomorrow monday tuesday wednesday thursday friday saturday sunday day days week month year time times group chat channel thread message remember recall check review show tell look see get got find give let know talk talked discussed discuss mentioned mention summarize recap help please about with from into over under out off down onto upon project task deployment work worked completed done progress status discussion decision conclusion context record history memory issue change changes design spec feature component thing things something anything also just still here there then than back again already very much many more most need want like one two'
    .split(
      ' ',
    ),
)

const GENERIC_SUBJECT_PREFIX = /^(?:这个|那个|其他|别的|所有|全部|别人|他人|大家|the|all|other|this|that)(?:的|\s|$)/u

function clauseEligibleForTopicRecall(clause: string): boolean {
  if (
    STRONG_RECALL_VERB.test(clause)
    && (WORK_ARTIFACT.test(clause) || STATUS_OR_RECORD.test(clause) || PAST_CONTEXT.test(clause))
  ) {
    return true
  }
  if (LOOKUP_VERB.test(clause) && (STATUS_OR_RECORD.test(clause) || PAST_CONTEXT.test(clause))) {
    return true
  }
  return WORK_ARTIFACT.test(clause) && STATUS_OR_RECORD.test(clause) && INQUIRY_MARKER.test(clause)
}

function extractClauseTopics(clause: string): string[] {
  const classicEnglish = CLASSIC_ENGLISH_SUBJECT.exec(clause)
  if (classicEnglish?.[1]) {
    const subject = classicEnglish[1].trim().toLowerCase()
    if (subject && !GENERIC_SUBJECT_PREFIX.test(subject) && !ENGLISH_STOP_WORDS.has(subject)) {
      return [subject]
    }
    return []
  }

  const scrubbed = clause
    .replace(CHINESE_BOILERPLATE, ' ')
    .replace(/\b(?:mr|pr|cr)[#\s-]*(\d{3,12})\b/giu, ' $1 ')
    .replace(/#/gu, ' ')

  const topics: string[] = []
  for (const match of scrubbed.matchAll(/[A-Za-z0-9][A-Za-z0-9_-]*|\p{Script=Han}+/gu)) {
    const raw = match[0]
    if (/^\p{Script=Han}+$/u.test(raw)) {
      for (const segment of raw.split('的')) {
        const cleaned = segment.replace(CHINESE_EDGE_PARTICLES, '')
        if (cleaned.length >= 2 && cleaned.length <= 32 && !CHINESE_STOP_WORDS.has(cleaned)) {
          topics.push(cleaned)
        }
      }
      continue
    }
    const lower = raw.toLowerCase()
    if (/^\d+$/u.test(lower)) {
      if (lower.length >= 3 && lower.length <= 12 && !/^(?:19|20)\d{2}$/u.test(lower)) {
        topics.push(lower)
      }
      continue
    }
    if (lower.length >= 3 && lower.length <= 64 && !ENGLISH_STOP_WORDS.has(lower)) {
      topics.push(lower)
    }
  }
  return topics
}

/** Interpret only the actual incoming request, never an Agent's query or claimed role. */
export function ownAdministratorRecall(request: string | undefined): OwnMemoryRecall | undefined {
  if (!request || request.length > 2048 || QUOTED_OR_CODE.test(request)) return undefined
  const cleaned = request.replace(LEADING_MENTIONS, '').trim()
  if (!cleaned) return undefined
  if (NEGATION_PREFIX.test(cleaned) || FORBIDDEN_REQUEST.test(cleaned) || THIRD_PARTY_POSSESSIVE.test(cleaned)) {
    return undefined
  }

  const rawClauses = cleaned
    .split(/[，,；;。！？!?\n\r]+/u)
    .flatMap(part =>
      part.split(/\s+(?:and|then)\s+(?=(?:please\s+)?(?:review|check|help|look|tell|show|summarize|update|fix)\b)/iu)
    )
    .map(part => part.replace(LEADING_MENTIONS, '').trim())
    .filter(Boolean)

  let recentWork = false
  const topics: string[] = []

  for (const clause of rawClauses) {
    if (NEGATION_PREFIX.test(clause)) {
      if (NEGATED_RECALL_SIGNAL.test(clause)) return undefined
      continue
    }
    if (RECENT_WORK_CLAUSE.test(clause)) {
      recentWork = true
      continue
    }
    if (!clauseEligibleForTopicRecall(clause)) continue
    for (const topic of extractClauseTopics(clause)) {
      if (!topics.includes(topic) && topics.length < 8) topics.push(topic)
    }
  }

  if (topics.length) return { topics }
  if (recentWork) return { recentWork: true }
  return undefined
}

/** Existing positive management grants establish the role; explicit task/send denies still win. */
export function channelMemoryAdministrator(
  policy: ChannelConversationPolicy,
  source: ChannelEventRef,
  sourceAdministrator = false,
): boolean {
  return policy.enabled && !!source.actor?.userId && source.actor.adapterId === source.adapterId
    && source.actor.accountId === source.accountId && source.actor.tenantId === source.tenantId
    && !channelPolicyDenied(policy, 'dispatch', source) && !channelPolicyDenied(policy, 'send', source)
    && ['allow-user', 'deny-user', 'reset-user'].every(command => !channelCommandDenied(policy, source, command))
    && (sourceAdministrator
      || ['allow-user', 'deny-user', 'reset-user'].every(command =>
        channelPolicyAllows(policy, 'command', source, command)
      ))
}

export function ownRecallMatches(
  record: { kind?: string; title?: string; tags?: string[]; summary?: string; keywords?: string; updatedAt?: string },
  recall: OwnMemoryRecall,
  now: string,
): boolean {
  const topic = [record.title, record.summary, record.keywords, ...(record.tags ?? [])].join(' ').toLowerCase()
  if (!['fact', 'conversation', 'collaboration'].includes(record.kind ?? '')) return false
  if (recall.topics) return recall.topics.some(word => topic.includes(word))
  // An overview is recent task knowledge, not a person's preference/profile or the complete private archive.
  return recall.recentWork === true
    && typeof record.updatedAt === 'string' && Date.parse(record.updatedAt) >= Date.parse(now) - 30 * 86400000
    && Date.parse(record.updatedAt) <= Date.parse(now)
    && /项目|任务|工作|进度|进展|部署|发布|上线|实现|开发|修复|验收|测试|评审|需求|变更|组件|设计|方案|讨论|排查|\b(?:project|task|work|progress|deploy\w*|release|implement\w*|develop\w*|fix|validat\w*|test\w*|mr|pr|cr|review\w*|design|spec|change|component|discussion)\b/iu
      .test(topic)
}
