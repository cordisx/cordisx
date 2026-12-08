import { mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { acquireKernelOperationLock, KernelOperationBusyError } from './kernel-operation-lock.js'

/** Serialize writers in distinct same-profile Host owners using a stable kernel mutex. */
export async function lockChatExecutionStore(file: string): Promise<() => Promise<void>> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + 5_000
  while (true) {
    try {
      return await acquireKernelOperationLock(`${file}.lock`)
    } catch (error) {
      if (!(error instanceof KernelOperationBusyError) || Date.now() >= deadline) throw error
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
}

export async function lockChatExecutionThread(file: string, hostId: string, threadId: string) {
  const id = createHash('sha256').update(hostId).update('\0').update(threadId).digest('hex')
  return await lockChatExecutionStore(`${file}.thread-${id}`)
}

export async function lockChatExecutionCreation(file: string) {
  return await lockChatExecutionStore(`${file}.creation`)
}
