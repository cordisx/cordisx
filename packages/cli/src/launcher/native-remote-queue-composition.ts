import { bindDelegatedProviderStamp } from './native-delegated-binding.js'
import type { NativeMessageScopeCheck } from './attached-codex-messages.js'
import { createHash } from 'node:crypto'
import { NativeQueueAuthority } from '../../assets/launcher/native-queue-authority.mjs'
import type { NativeSubmissionCdpAuthority } from './native-submission-cdp-channel.js'
import type { NativeSubmissionControlServer } from './native-submission-control-server.js'
import type { NativeSubmissionScope } from './native-submission-controller.js'
import type { NativeSubmissionController } from './native-submission-controller.js'
import type { RemoteTerminalProviderClient } from './remote-terminal-provider-client.js'
import type { NativeProviderSelection } from '../renderer/native-provider-submission-policy.js'
import { type NativeRemoteQueueLease, nativeRemoteQueueWriteChecks } from './native-remote-queue-write.js'

type QueueLease = NativeRemoteQueueLease

export function nativeRemoteQueueComposition(input: {
  readonly attachedCodexMessages?: NativeMessageScopeCheck | undefined
  readonly directory: string
  readonly remote: RemoteTerminalProviderClient
  readonly cdp: NativeSubmissionCdpAuthority
  readonly control: NativeSubmissionControlServer
  readonly controller: NativeSubmissionController
  readonly source: (id: string) => string | undefined
  readonly validate: (selection: NativeProviderSelection) => Promise<boolean>
  readonly validateImage: (selection: NativeProviderSelection) => Promise<boolean>
}) {
  const { remote, cdp, control } = input
  const sameOwner = (left: { id: string; generation: string } | undefined, right: { id: string; generation: string }) =>
    left?.id === right.id && left.generation === right.generation
  if (input.attachedCodexMessages) bindDelegatedProviderStamp(input)
  const authority = new NativeQueueAuthority<NativeSubmissionScope, QueueLease>({
    directory: input.directory,
    dependencies: {
      scopeIdentity: scope => createHash('sha256').update(JSON.stringify(scope)).digest('hex'),
      checkScope: scope => cdp.runtime.revalidate(scope, false),
      selectionSnapshot: scope => {
        const state = cdp.selection.snapshot(scope)
        return scope.threadId === undefined ? null : {
          threadId: scope.threadId,
          providerId: state.effective.providerId,
          model: state.effective.model,
          revision: String(state.revision),
          pending: state.pending !== undefined || state.pendingProviderIntent !== undefined,
        }
      },
      async resolveRemote(selection) {
        if (input.source(selection.providerId) !== 'remote' || !await input.validate(selection)) return null
        return remote.queueOwner(selection) ?? null
      },
      currentRemote: selection =>
        input.source(selection.providerId) === 'remote'
          ? remote.queueOwner(selection) ?? null
          : null,
      async prepareLease({ selection, owner }) {
        if (!sameOwner(remote.queueOwner(selection), owner)) throw new Error('Queue owner changed')
        const borrowed = input.controller.borrowRemoteQueueLease(selection)
        let lease: QueueLease['lease']
        if (borrowed && borrowed.current?.() !== false && await borrowed.validate().catch(() => false)) {
          lease = borrowed
        } else {
          if (!sameOwner(remote.queueOwner(selection), owner)) throw new Error('Queue owner changed')
          lease = await remote.prepare(selection)
        }
        try {
          if (!lease.serviceFingerprint || !sameOwner(remote.queueOwner(selection), owner)) {
            throw new Error('Queue service identity unavailable')
          }
          return {
            lease,
            serviceFingerprint: lease.serviceFingerprint,
          }
        } catch (error) {
          await lease.dispose()
          throw error
        }
      },
      validateLease: ({ lease }, { selection, owner }) =>
        sameOwner(remote.queueOwner(selection), owner) && lease.validate(),
      validateImage: selection => input.validateImage(selection),
      ...nativeRemoteQueueWriteChecks({ remote, source: input.source }),
      disposeLease: ({ lease }) => lease.dispose(),
      async readThread(threadId) {
        const value = await control.nativeRequest('thread/read', { threadId, includeTurns: false }) as {
          thread?: { id?: string; modelProvider?: string; model?: string; status?: { type?: string } }
        }
        const thread = value?.thread
        const page = thread?.id === threadId && thread.status?.type === 'active'
          ? await control.nativeRequest('thread/turns/list', {
            threadId,
            limit: 1,
            itemsView: 'notLoaded',
            sortDirection: 'desc',
          }) as { data?: readonly { id?: string; status?: string }[] }
          : undefined
        const latest = Array.isArray(page?.data) && page.data.length === 1 ? page.data[0] : undefined
        return {
          threadId,
          exists: thread?.id === threadId,
          ...(thread?.modelProvider === undefined ? {} : { providerId: thread.modelProvider }),
          ...(thread?.model === undefined ? {} : { model: thread.model }),
          idle: thread?.status?.type === 'idle',
          ...(latest?.status === 'inProgress' && typeof latest.id === 'string' ? { activeTurnId: latest.id } : {}),
        }
      },
      async canReplay({ threadId, selection, owner, serviceFingerprint }) {
        const bound = () => input.controller.validateRemoteBinding({ ...selection, serviceFingerprint })
        if (
          input.source(selection.providerId) !== 'remote' || !sameOwner(remote.queueOwner(selection), owner)
          || !cdp.queueReplayAllowed(threadId, selection)
        ) return false
        // Queue authority refreshes the selected owner after this replay check;
        // the bound lease renewal already validates its model and service.
        const [route, binding] = await Promise.all([
          control.remoteThreadRoute(threadId, selection.providerId).catch(() => false),
          bound().catch(() => false),
        ])
        return route && binding && input.source(selection.providerId) === 'remote'
          && sameOwner(remote.queueOwner(selection), owner) && cdp.queueReplayAllowed(threadId, selection)
          && await control.remoteThreadRoute(threadId, selection.providerId)
      },
    },
  })
  cdp.bindQueueAuthority({
    isRemote: selection => input.source(selection.providerId) === 'remote',
    prepare: (scope, action) => authority.prepare(scope, action),
    bind: (
      scope,
      admission,
      threadId,
      queueId,
      digest,
      textDigest,
      contextDigest,
      previous,
      diagnostic,
      compactImage,
    ) =>
      authority.bind(
        scope,
        admission,
        threadId,
        queueId,
        digest,
        textDigest,
        contextDigest,
        previous,
        diagnostic,
        compactImage,
      ),
  })
  control.bindQueueAuthority(authority)
  return authority
}
