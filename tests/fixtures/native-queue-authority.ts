import { NativeQueueAuthority } from '../../packages/cli/assets/launcher/native-queue-authority.mjs'

export const threadId = 'native-thread'
export const queueId = 'queue-row'
export const payloadDigest = 'a'.repeat(64)
export const textDigest = 'b'.repeat(64)
export const scope = { id: 'renderer-generation-1', valid: true }

export function fixture(directoryPath: () => string) {
  const state = {
    selected: { threadId, providerId: 'provider-a', model: 'model-a', revision: '1', pending: false },
    owner: { id: 'stable-owner', generation: 'owner-generation-1' },
    thread: {
      threadId,
      exists: true,
      providerId: 'provider-a',
      model: 'model-a',
      idle: true,
      activeTurnId: undefined as string | undefined,
    },
    catalog: true,
    replay: true,
    validLease: true,
    imageAllowed: true,
    serviceFingerprint: 'c'.repeat(64),
    serial: 0,
    disposed: [] as number[],
    cleanupReports: 0,
    beforePrepare: undefined as undefined | (() => Promise<void>),
    beforeValidate: undefined as undefined | (() => Promise<void>),
    beforeRead: undefined as undefined | (() => Promise<void>),
    beforeReplay: undefined as undefined | (() => Promise<void>),
  }
  const dependencies = {
    scopeIdentity: (value: typeof scope) => value.id,
    checkScope: async (value: typeof scope) => value.valid,
    selectionSnapshot: async () => ({ ...state.selected }),
    resolveRemote: async (picked: { providerId: string; model: string }) =>
      state.catalog && picked.providerId === 'provider-a' && picked.model === 'model-a' ? { ...state.owner } : null,
    prepareLease: async () => {
      const id = ++state.serial
      await state.beforePrepare?.()
      return {
        id,
        serviceFingerprint: state.serviceFingerprint,
        privateConfig: { apiKey: 'private-credential', endpoint: 'private-endpoint', leaseId: id },
      }
    },
    validateLease: async () => {
      await state.beforeValidate?.()
      return state.validLease
    },
    disposeLease: async (lease: { id: number }) => {
      state.disposed.push(lease.id)
    },
    readThread: async () => {
      await state.beforeRead?.()
      return { ...state.thread }
    },
    canReplay: async () => {
      await state.beforeReplay?.()
      return state.replay
    },
    validateImage: async () => state.imageAllowed,
    onDisposeError: () => {
      state.cleanupReports++
    },
  }
  const create = (options = {}) => new NativeQueueAuthority({ directory: directoryPath(), dependencies, ...options })
  return { state, dependencies, create }
}
