import type { ChannelEventRef } from '@cordisx/channel-runtime'
import type { NativeBridgeMethod } from './native-submission-control-server.js'
import { isGenericDirectDisplayName } from './channel-conversation-display-store.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const safeName = (value: unknown, kind?: ChannelEventRef['kind']): string | undefined => {
  if (typeof value !== 'string') return undefined
  const name = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()
  if (!name || /^(?:oc_|ou_)[A-Za-z0-9_]+$/u.test(name)) return undefined
  if (kind === 'direct' && isGenericDirectDisplayName(name)) return undefined
  return name.slice(0, 96)
}
export function channelPlatformLabel(adapterId: string): string {
  return adapterId === 'feishu' ? '飞书' : adapterId === 'lark' ? 'Lark' : adapterId
}
export function channelChatTitle(event: Pick<ChannelEventRef, 'adapterId' | 'kind'>, name?: string): string {
  const platform = channelPlatformLabel(event.adapterId)
  return `${platform} · ${safeName(name, event.kind) ?? (event.kind === 'direct' ? '私聊' : '群聊')}`.slice(0, 120)
}
export function channelEventInitialTitleName(
  event: Pick<ChannelEventRef, 'kind'>,
  context?: {
    readonly conversation?: { readonly name?: string }
    readonly sender?: { readonly name?: string }
  },
): string | undefined {
  if (event.kind === 'direct') {
    return safeName(context?.conversation?.name, 'direct') ?? safeName(context?.sender?.name, 'direct')
  }
  return safeName(context?.conversation?.name, event.kind)
}
export function isGenericDirectChannelTitle(
  title: unknown,
  event: Pick<ChannelEventRef, 'adapterId' | 'kind'>,
): boolean {
  if (event.kind !== 'direct' || typeof title !== 'string') return false
  const prefix = `${channelPlatformLabel(event.adapterId)} · `
  const trimmed = title.trim()
  if (!trimmed.startsWith(prefix)) return false
  return isGenericDirectDisplayName(trimmed.slice(prefix.length))
}

/** Only automatic chats are organized. User renames/moves permanently stop that automatic action. */
export class ChannelChatOrganization {
  private tail: Promise<unknown> = Promise.resolve()
  private readonly owned = new Map<string, { title: string; grouped: boolean }>()
  constructor(
    private readonly input: {
      nativeRequest(method: NativeBridgeMethod, params: Readonly<Record<string, unknown>>): Promise<unknown>
    },
  ) {}
  async created(threadId: string, title: string, sectionName: string | undefined) {
    const entry = { title, grouped: false }
    this.owned.set(threadId, entry)
    const task = this.tail.then(async () => {
      const read = object(await this.input.nativeRequest('thread/read', { threadId, includeTurns: false }))
      const thread = object(read.thread)
      if (thread.id !== threadId || thread.section || !sectionName || thread.name && thread.name !== title) return
      const sections: Record<string, unknown>[] = []
      let cursor: string | undefined
      for (let page = 0; page < 10; page++) {
        const response = object(
          await this.input.nativeRequest('threadSection/list', { limit: 100, ...(cursor ? { cursor } : {}) }),
        )
        if (!Array.isArray(response.data)) throw new Error('SIDEBAR_GROUP_UNAVAILABLE')
        sections.push(...response.data.map(object))
        if (typeof response.nextCursor !== 'string' || response.nextCursor === cursor) break
        cursor = response.nextCursor
      }
      let section = sections.find(row => row.name === sectionName)
      if (!section) {
        const created = object(await this.input.nativeRequest('threadSection/create', { name: sectionName }))
        section = object(created.section ?? created)
      }
      if (typeof section.id !== 'string') throw new Error('SIDEBAR_GROUP_UNAVAILABLE')
      const current = object(
        object(await this.input.nativeRequest('thread/read', { threadId, includeTurns: false })).thread,
      )
      if (current.section || current.name && current.name !== title) return
      await this.input.nativeRequest('thread/section/move', { threadId, sectionId: section.id, beforeThreadId: null })
      const final = object(
        object(await this.input.nativeRequest('thread/read', { threadId, includeTurns: false })).thread,
      )
      if (object(final.section).id !== section.id) throw new Error('SIDEBAR_GROUP_READBACK_FAILED')
      entry.grouped = true
    })
    this.tail = task.catch(() => undefined)
    await task
  }
  async refineTitle(threadId: string, title: string) {
    const task = this.tail.then(async () => {
      const own = this.owned.get(threadId)
      if (!own || own.title === title) return
      const thread = object(
        object(await this.input.nativeRequest('thread/read', { threadId, includeTurns: false })).thread,
      )
      if (thread.name !== own.title) {
        this.owned.delete(threadId)
        return
      }
      await this.input.nativeRequest('thread/name/set', { threadId, name: title })
      const readback = object(
        object(await this.input.nativeRequest('thread/read', { threadId, includeTurns: false })).thread,
      )
      if (readback.name !== title) throw new Error('CHAT_TITLE_READBACK_FAILED')
      own.title = title
    })
    this.tail = task.catch(() => undefined)
    await task
  }
  async refineGenericDirectTitle(
    threadId: string,
    event: Pick<ChannelEventRef, 'adapterId' | 'kind'>,
    title: string,
  ): Promise<'updated' | 'unchanged' | 'not-generic'> {
    if (event.kind !== 'direct' || isGenericDirectChannelTitle(title, event)) return 'unchanged'
    const task = this.tail.then(async (): Promise<'updated' | 'unchanged' | 'not-generic'> => {
      const thread = object(
        object(await this.input.nativeRequest('thread/read', { threadId, includeTurns: false })).thread,
      )
      if (thread.id !== threadId) return 'unchanged'
      if (thread.name === title) return 'unchanged'
      if (!isGenericDirectChannelTitle(thread.name, event)) return 'not-generic'
      await this.input.nativeRequest('thread/name/set', { threadId, name: title })
      const readback = object(
        object(await this.input.nativeRequest('thread/read', { threadId, includeTurns: false })).thread,
      )
      if (readback.name !== title) throw new Error('CHAT_TITLE_READBACK_FAILED')
      const own = this.owned.get(threadId)
      if (own) own.title = title
      return 'updated'
    })
    this.tail = task.catch(() => undefined)
    return await task
  }
}

export function organizeDispatchedChannelChat(
  organization: ChannelChatOrganization,
  sessionId: string,
  created: boolean,
  event: ChannelEventRef,
  title: string,
  initialName: string | undefined,
  options: {
    readonly sectionName?: (() => string | undefined) | undefined
    readonly name?: ((event: ChannelEventRef) => Promise<string | undefined>) | undefined
    readonly report?: ((code: string) => void) | undefined
  },
): void {
  if (created) {
    void organization.created(sessionId, title, options.sectionName ? options.sectionName() : '外部连接')
      .catch(() => options.report?.('CHANNEL_CHAT_ORGANIZATION_UNAVAILABLE'))
    void options.name?.(event).then(name => organization.refineTitle(sessionId, channelChatTitle(event, name)))
      .catch(() => undefined)
    return
  }
  if (event.kind !== 'direct') return
  const resolved = initialName ? Promise.resolve(initialName) : (options.name?.(event) ?? Promise.resolve(undefined))
  void resolved.then(name =>
    name ? organization.refineGenericDirectTitle(sessionId, event, channelChatTitle(event, name)) : undefined
  ).catch(() => undefined)
}
