import type { ChannelUserInput } from '@cordisx/channel-runtime'
import type { ChannelCommandAddressing } from './channel-command-users.js'
import type { ChannelConversationStore } from './channel-conversation-store.js'
import { CALLER } from './channel-conversation-consumer-contract.js'

/** Persist incoming input before dispatch, retaining existing acceptance state. */
export async function storeChannelInput(store: ChannelConversationStore, input: {
  recordId: string
  message: ChannelUserInput
  mentionedBot: boolean
  persisted: boolean
  addressing?: ChannelCommandAddressing | undefined
}) {
  const { recordId, message, mentionedBot, persisted, addressing } = input
  return await store.mutate(state => {
    const prior = state.inputs[recordId]
    if (prior) {
      state.inputs[recordId] = {
        ...prior,
        mentionedBot: prior.mentionedBot || mentionedBot,
        persisted: prior.persisted || persisted,
        ...(addressing === undefined ? {} : { addressing: structuredClone(addressing) }),
      }
      return
    }
    state.inputs[recordId] = {
      recordId,
      input: structuredClone(message),
      mentionedBot,
      sequence: state.nextSequence++,
      persisted,
      ...(addressing === undefined ? {} : { addressing: structuredClone(addressing) }),
      accepted: false,
      routed: false,
    }
    return true
  })
}

/** Restore durable input records without changing the cursor until they are received. */
export async function catchupChannelInputs(
  store: ChannelConversationStore,
  access: import('./channel-conversation-tools.js').ChannelConversationAccess | undefined,
  signal: AbortSignal,
  receive: (recordId: string, input: ChannelUserInput) => Promise<void>,
) {
  if (!access) return
  const accounts = access.accounts()
  if (!accounts.length) return
  const cursor = store.read(state => state.inputCursor)
  const read = await access.runtime.inputsSince(
    CALLER,
    accounts.map(account => ({ account: account.ref })),
    cursor,
    100,
  )
  if (signal.aborted) return
  for (const message of read.messages) await receive(message.recordId, message.input)
  if (read.cursor !== cursor) {
    await store.mutate(state => {
      state.inputCursor = read.cursor
    })
  }
}

export function readUnroutedChannelInputs(store: ChannelConversationStore) {
  return store.read(state =>
    Object.values(state.inputs)
      .filter(record => record.persisted && !record.routed)
      .slice(0, 100)
      .map(record => structuredClone(record))
  )
}

export function readActiveChannelJobs(store: ChannelConversationStore) {
  return store.read(state =>
    Object.values(state.jobs)
      .filter(job =>
        ['queued', 'running', 'replying', 'reconciliation-required'].includes(job.state)
        || job.state === 'failed' && job.failureNotice === 'pending'
      )
      .map(job => structuredClone(job))
  )
}

export function selectActiveChannelJobsBatch(store: ChannelConversationStore, currentOffset: number) {
  const jobs = readActiveChannelJobs(store)
  const offset = jobs.length ? currentOffset % jobs.length : 0
  const selected = [...jobs.slice(offset), ...jobs.slice(0, offset)].slice(0, 8)
  return { selected, nextOffset: offset + selected.length }
}
