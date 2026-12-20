import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { lockChatExecutionCreation, lockChatExecutionThread } from '../launcher/chat-execution-store-lock.js'
import { attachedExecutionWithoutOwner } from './attached-execution-fallback.js'
import { projectNativeExecutionRequest } from './owner-adapter-native-execution.js'
import { ChatExecutionPreferences } from '../launcher/chat-execution-preferences.js'
import { ChatExecutionDispatchJournal } from '../launcher/chat-execution-dispatch-journal.js'

const NON_TRANSIENT_EXECUTION_ERRORS = new Set([
  'EXECUTION_STATE_UNCONFIRMED',
  'EXECUTION_REQUEST_INVALID',
  'EXECUTION_CAPTURE_UNAVAILABLE',
  'REVIEW_PROVIDER_SCOPE_MISMATCH',
  'REVIEW_PARENT_MODEL_NOT_IN_CATALOG',
])

const isFailOpenExecutionError = (error: unknown): boolean =>
  !(error instanceof Error && NON_TRANSIENT_EXECUTION_ERRORS.has(error.message))

const isOwnerUnavailableError = (error: unknown): boolean =>
  error instanceof Error
  && ['EXECUTION_OWNER_UNAVAILABLE', 'EXECUTION_OWNER_RESULT_UNKNOWN'].includes(error.message)

/** Route execution settings to the live owner; fallback captures are local to this adapter generation. */
export function createAttachedExecutionControl(input: {
  homeDir: string
  profileId: string
  owner(): { nativeExecution(value: Record<string, unknown>): Promise<unknown> } | undefined
}) {
  const captures = new Map<
    string,
    { method: 'thread/start' | 'thread/resume' | 'turn/start'; threadId?: string; release?: () => Promise<void> }
  >()
  const observations = new Map<string, Promise<unknown>>()
  const failedObservations = new Map<string, Record<string, unknown>>()
  const file = path.join(input.homeDir, 'apps', 'codex', 'profiles', input.profileId, 'chat-execution.json')
  const journal = new ChatExecutionDispatchJournal(file)
  const markUncertain = async (threadId: string) => {
    const preferences = await ChatExecutionPreferences.open({
      file,
      configPath: path.join(input.homeDir, 'config.json'),
      appId: 'codex',
      profileId: input.profileId,
      skipDispatchRecovery: true,
    })
    try {
      await preferences.markRecoveredDispatch(threadId)
    } finally {
      await preferences.close()
    }
  }
  const execute = async (value: Record<string, unknown>): Promise<unknown> => {
    const id = typeof value.captureId === 'string' ? value.captureId : undefined
    const fallback = id ? captures.get(id) : undefined
    if (fallback && id) {
      if (value.type === 'execution-queue-pin') {
        if (fallback.release) return true
        const release = fallback.method === 'thread/start'
          ? await lockChatExecutionCreation(file)
          : await lockChatExecutionThread(file, 'local', fallback.threadId!)
        try {
          if (input.owner()) return false
          if (fallback.threadId && !await journal.recover(fallback.threadId, () => markUncertain(fallback.threadId!))) {
            return false
          }
          await attachedExecutionWithoutOwner(input, {
            type: 'execution-prepare',
            method: fallback.method,
            params: fallback.threadId ? { threadId: fallback.threadId } : {},
          }, true)
          if (input.owner()) return false
          if (fallback.threadId) await journal.register(id, fallback.threadId)
          else await journal.registerCreation(id)
          if (input.owner()) {
            await journal.remove(id)
            return false
          }
          fallback.release = release
          return true
        } finally {
          if (!fallback.release) await release()
        }
      }
      if (value.type === 'execution-queue-unpin') {
        await fallback.release?.()
        delete fallback.release
        return undefined
      }
      if (['execution-complete', 'execution-abandon', 'execution-uncertain'].includes(String(value.type))) {
        const release = fallback.release ?? (value.type === 'execution-uncertain' && fallback.threadId
          ? await lockChatExecutionThread(file, 'local', fallback.threadId)
          : undefined)
        try {
          if (value.type === 'execution-uncertain' && fallback.threadId) await markUncertain(fallback.threadId)
          const result = value.result && typeof value.result === 'object' ? value.result as Record<string, unknown> : {}
          const thread = result.thread && typeof result.thread === 'object'
            ? result.thread as Record<string, unknown>
            : {}
          if (
            !fallback.threadId && (value.type === 'execution-uncertain'
              || value.type === 'execution-complete' && value.accepted === true
                && (typeof thread.id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(thread.id)))
          ) {
            await journal.uncertainCreation(id)
          } else await journal.remove(id)
        } finally {
          await release?.()
          delete fallback.release
        }
        captures.delete(id)
        return undefined
      }
      throw new Error('EXECUTION_CAPTURE_UNAVAILABLE')
    }
    const owner = input.owner()
    if (!owner) {
      let result: unknown
      try {
        result = await attachedExecutionWithoutOwner(input, value)
      } catch (error) {
        if (value.type === 'execution-prepare' && isOwnerUnavailableError(error)) {
          return { fields: {} }
        }
        if (value.type === 'execution-observed' && isOwnerUnavailableError(error)) {
          return undefined
        }
        throw error
      }
      const params = value.params && typeof value.params === 'object' ? value.params as Record<string, unknown> : {}
      if (
        value.type === 'execution-prepare' && (value.method === 'turn/start' || value.method === 'thread/resume')
        && typeof params.threadId === 'string'
      ) {
        const captureId = `fallback-${randomUUID()}`
        captures.set(captureId, { method: value.method, threadId: params.threadId })
        return { ...result as object, captureId }
      }
      if (value.type === 'execution-prepare' && value.method === 'thread/start') {
        const captureId = `fallback-${randomUUID()}`
        captures.set(captureId, { method: 'thread/start' })
        return { ...result as object, captureId }
      }
      return result
    }
    try {
      const result = await owner.nativeExecution(projectNativeExecutionRequest(value))
      if (input.owner() !== owner) {
        if (value.type === 'execution-prepare') return { fields: {} }
        if (value.type === 'execution-observed') {
          try {
            return await attachedExecutionWithoutOwner(input, projectNativeExecutionRequest(value))
          } catch (error) {
            if (isOwnerUnavailableError(error)) return undefined
            throw error
          }
        }
        throw new Error('EXECUTION_OWNER_RESULT_UNKNOWN')
      }
      return result
    } catch (error) {
      if (value.type === 'execution-prepare' && isFailOpenExecutionError(error)) {
        return { fields: {} }
      }
      if (value.type === 'execution-observed' && isFailOpenExecutionError(error)) {
        try {
          return await attachedExecutionWithoutOwner(input, projectNativeExecutionRequest(value))
        } catch (fallbackError) {
          if (isOwnerUnavailableError(fallbackError)) return undefined
          throw fallbackError
        }
      }
      throw error
    }
  }
  const perform = async (value: Record<string, unknown>): Promise<unknown> => {
    const params = value.params && typeof value.params === 'object' ? value.params as Record<string, unknown> : {}
    const threadId = value.type === 'execution-observed'
      ? value.threadId
      : value.type === 'execution-prepare'
      ? params.threadId
      : undefined
    if (typeof threadId !== 'string') return await execute(value)
    const previous = observations.get(threadId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(async () => {
      if (failedObservations.has(threadId)) {
        try {
          await attachedExecutionWithoutOwner(input, failedObservations.get(threadId)!)
          failedObservations.delete(threadId)
        } catch (error) {
          if (value.type === 'execution-observed') {
            const latest = projectNativeExecutionRequest(value)
            const earlier = failedObservations.get(threadId)!
            failedObservations.set(threadId, {
              type: 'execution-observed',
              threadId,
              settings: { ...earlier.settings as object, ...latest.settings as object },
            })
            throw error
          }
          return { executionError: 'EXECUTION_STATE_UNCONFIRMED' }
        }
      }
      try {
        const result = await execute(value)
        if (value.type === 'execution-observed') failedObservations.delete(threadId)
        return result
      } catch (error) {
        if (value.type === 'execution-observed') failedObservations.set(threadId, projectNativeExecutionRequest(value))
        throw error
      }
    })
    observations.set(threadId, next)
    try {
      return await next
    } finally {
      if (observations.get(threadId) === next) observations.delete(threadId)
    }
  }
  const active = new Set<Promise<unknown>>()
  let closing = false
  const control = (value: Record<string, unknown>): Promise<unknown> => {
    if (closing) {
      if (value.type === 'execution-prepare') return Promise.resolve({ fields: {} })
      if (value.type === 'execution-observed') return Promise.resolve(undefined)
      return Promise.reject(new Error('EXECUTION_OWNER_UNAVAILABLE'))
    }
    const operation = perform(value)
    active.add(operation)
    void operation.finally(() => active.delete(operation)).catch(() => undefined)
    return operation
  }
  return Object.assign(control, {
    async close() {
      closing = true
      while (active.size) await Promise.allSettled([...active])
      for (const id of captures.keys()) {
        await execute({ type: journal.owns(id) ? 'execution-uncertain' : 'execution-abandon', captureId: id })
      }
    },
  })
}
