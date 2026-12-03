import type { ChannelCommandAddressing } from './channel-command-users.js'

export type ChannelUserAccessEffect = 'allow' | 'deny' | 'reset'
const normal = (text: string) => text.normalize('NFKC').trim().replace(/\s+/gu, ' ')

function request(text: string | undefined): string | undefined {
  if (!text || text.length > 2048 || /[“”「」『』`\n\r]/u.test(text)) return undefined
  return text.trim().replace(/[。.!！]+$/u, '').replace(/(?:吧|一下|就行|就好)$/u, '').trim()
}

/** A single affirmative instruction, never a paraphrase supplied by the model. */
export function channelUserAccessIntent(text: string | undefined, effect: ChannelUserAccessEffect) {
  let value = request(text)
  if (!value) return undefined
  value = value.replace(/^(?:请|麻烦)?(?:帮我)?/u, '')
  const account = value.startsWith('在本账号')
  if (account) value = value.slice(4)
  value = value.replace(/^(?:在本群|在当前对话)/u, '')
  const patterns = {
    allow: [
      /^(?:给|为)\s*(.+?)\s*(?:授权|开白|加白|发起任务|(?:开通|授予|提供)(?:使用|任务)?权限|使用权限)$/u,
      /^允许\s*(.+?)\s*(?:授权|开白|加白|使用|使用机器人|发起任务)$/u,
      /^(?:让|准许)\s*(.+?)\s*(?:(?:在本群|在这个群|在当前对话)\s*)?(?:可以)?(?:使用|使用机器人|发起任务)$/u,
      /^(?:把|将)\s*(.+?)\s*(?:加入|添加到)白名单$/u,
    ],
    deny: [/^(?:禁止|拉黑)\s*(.+?)(?:\s*(?:发起任务|的任务权限))?$/u],
    reset: [/^(?:恢复|重置)\s*(.+?)\s*(?:权限|的任务权限)$/u],
  }
  const user = patterns[effect].map(pattern => pattern.exec(value)?.[1]?.trim()).find(Boolean)
  // Avoid treating additional commands, qualifiers or quoted speech as a target.
  if (
    !user || /[,，;；!?？！"'<>]|不要|别|不许|不能|其他群|所有人|然后|但是|他说/u.test(user)
    || (user.match(/@/gu)?.length ?? 0) > 1 || /\s(?:和|与|及)\s/u.test(user)
  ) return undefined
  return { user, account }
}

export function channelSameUserArgument(left: string, right: string): boolean {
  return normal(left) === normal(right)
}

/** A native mention may be passed as its ID only when the source identifies it uniquely. */
export function channelUserArgumentMatches(
  original: string,
  argument: string,
  addressing: ChannelCommandAddressing | undefined,
): boolean {
  if (channelSameUserArgument(original, argument)) return true
  if (!original.startsWith('@')) return false
  const matches = new Set(
    (addressing?.mentions ?? []).filter(mention =>
      normal(mention.key) === normal(original) || mention.name && normal(`@${mention.name}`) === normal(original)
    ).map(mention => mention.userId),
  )
  if (matches.size !== 1) return false
  const id = [...matches][0]!
  return argument === id || argument === `id:${id}`
}

export function channelGroupBlockIntent(text: string | undefined, blocked: boolean): boolean {
  const value = request(text)?.replace(/^(?:请|麻烦)?(?:帮我)?/u, '')
  if (!value) return false
  return (blocked
    ? /^(?:禁止|禁用|拉黑)(?:本群|这个群|当前群)(?:的)?(?:任务|任务权限|发起任务)?$/u
    : /^(?:恢复|解除禁止|解除禁用|解除拉黑)(?:本群|这个群|当前群)(?:的)?(?:任务|任务权限)?$/u).test(value)
}
