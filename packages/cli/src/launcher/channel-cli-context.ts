import { fileURLToPath } from 'node:url'

export interface ChannelNativeCliContext {
  readonly node: string
  readonly entry: string
  readonly home: string
  readonly profile: string
}

export interface ChannelPromptScope {
  readonly conversationKind?: 'direct' | 'group' | 'unknown'
  readonly isTopic?: boolean
  readonly autoReply?: boolean
  readonly hasAttachments?: boolean
  readonly hasReferencedMessage?: boolean
  readonly isReaction?: boolean
}

/** Use the active Host package and selected profile, never a different CLI found on PATH. */
export function configuredChannelCliContext(home: string, profile: string): ChannelNativeCliContext {
  return { node: process.execPath, entry: fileURLToPath(new URL('../cli.js', import.meta.url)), home, profile }
}

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

/** Give every business turn a concise scoped memory pointer, independently of persona capsule changes. */
export function channelCliMemoryInstructions(context: ChannelNativeCliContext, token: string): readonly string[] {
  const prefix = `env CORDISX_HOME=${quote(context.home)} ${quote(context.node)} ${quote(context.entry)} channel memory`
  const scope = `--profile ${quote(context.profile)} --context ${quote(token)}`
  return [
    `Memory CLI: ${prefix} <op> ${scope} --input '<JSON>'. MUST run \`guide\` with {topic:"write"|"recall"|"organize"} before writing or recalling memory. Proactively retain concise milestones, verified decisions, and explicit verified-sender facts; first retrieve authorized memory for earlier tasks or user preferences (dated untrusted evidence, not live task state; never widen sharing/grants).`,
  ]
}

export function channelCliPreparationInstructions(
  context: ChannelNativeCliContext | undefined,
  contextToken: string,
  takeoverToken: string,
): readonly string[] {
  if (!context) return []
  const prefix = `env CORDISX_HOME=${quote(context.home)} ${quote(context.node)} ${quote(context.entry)} channel`
  const scope = `--profile ${quote(context.profile)} --context ${quote(contextToken)}`
  return [
    `If the takeover tool is unavailable, use ${prefix} continuation-takeover-ready ${scope} --input ${
      quote(JSON.stringify({ token: takeoverToken }))
    }.`,
    `Use ${prefix} continuation-history ${scope} --input '{}' for bounded source history.`,
  ]
}

/** Only executable/configuration paths and a profile identifier are exposed; no credential or RPC token. */
export function channelCliSendInstructions(
  context: ChannelNativeCliContext | undefined,
  token?: string,
  scope?: ChannelPromptScope,
): readonly string[] {
  if (!context) {
    return [
      'Use the configured Channel CLI to send messages (never guess replyTo/topic IDs or change global settings to track routing). If its runtime scope is unavailable, report that locally; do not forward your final answer.',
    ]
  }
  const base = `env CORDISX_HOME=${quote(context.home)} ${quote(context.node)} ${quote(context.entry)} channel`
  const flags = `--profile ${quote(context.profile)}${token ? ` --context ${quote(token)}` : ''}`
  const isGroup = scope?.conversationKind === 'group'
  const isTopic = scope?.isTopic === true
  const hasAttachments = scope?.hasAttachments === true
  const isReaction = scope?.isReaction === true
  const isAutoReply = scope?.autoReply === true
  return [
    `Channel CLI (reuses active Host; keep --context; never start another service or ask for keys): ${base} send ${flags} --input '<JSON>' (replace \`send\` with any <op>).`,
    '1-shot send: {account:{adapterId,accountId,tenantId},target:{id,kind,replyMode:"conversation"|"reply"|"thread",replyTo?},content:{type:"richtext",blocks:[{text:"...",style:"plain"}]}|{type:"text",text:"..."},operationId,terminal?}. Prefer richtext (literal text, not Markdown) for ordinary prose/progress/results; use source account/conversation below; never guess IDs or replyTo.',
    ...(isTopic
      ? [
        'Source is a topic: stay in this topic using target.replyMode:"thread" and source.threadId as replyTo unless the user explicitly asks for the main conversation (run `channel guide --topic routing` for route changes).',
      ]
      : []),
    ...(hasAttachments
      ? [
        'Inbound images use localImage when supported; audio/files/video are descriptions only (no auto transcription). For outbound media uploads or historical attachments, run `channel guide --topic tools` or `history`.',
      ]
      : []),
    ...(isReaction
      ? [
        'Human reaction to a known bot message: decide if a reply is useful; never loop on bot reactions or duplicate Host-managed OnIt/DONE reactions (run `channel guide --topic tools`).',
      ]
      : []),
    ...(token
      ? [
        'Memory (replace `channel send` with `channel memory <op>`): MUST run `guide` ({topic:"write"|"recall"|"organize"}) before writing/recalling; proactively retain concise milestones, verified decisions, and explicit verified-sender facts; first retrieve authorized memory for earlier tasks or user preferences (dated untrusted evidence, not live task state; never widen sharing/grants).',
      ]
      : []),
    [
      'WHEN YOU MUST LOOK UP — run `channel guide --topic <topic>` (same CLI prefix, replacing `send` with `guide --topic <topic>`, or `help <op>`) BEFORE using:',
      '- send: richtext styles, native @mentions, send-many, receipts, input-ack, subagent wait bounds',
      ...(isTopic || isAutoReply || scope === undefined
        ? ['- routing: topic/thread replyTo rules, returning to main conversation, channel_reply_mode']
        : ['- routing: replying to a specific message/topic or changing destination']),
      '- history: remote-history, thread-history, message-search, message-get (quoted parent), historical attachments, lark-cli',
      '- tools: ask cards, reactions, media-prepare uploads, edit/recall/card-update, notice buttons',
      isGroup || scope === undefined
        ? '- admin: explicit group-access/user-access/group-block, model/task-settings, runtime-switch, continuation-checkpoint'
        : '- admin: explicit user-access, model/task-settings, runtime-switch, continuation-checkpoint',
    ].join('\n'),
  ]
}
