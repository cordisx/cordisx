import type { NativeQueueOwner, NativeQueueReplaySelection } from '../../assets/launcher/native-queue-authority.mjs'
import type { RemotePreparedProvider, RemoteTerminalProviderClient } from './remote-terminal-provider-client.js'

export interface NativeRemoteQueueLease {
  readonly lease: Pick<RemotePreparedProvider, 'validate' | 'current' | 'dispose' | 'serviceFingerprint'>
  readonly serviceFingerprint: string
}

/** Compare the retained owner epoch and target model, not unrelated catalog entries. */
export function nativeRemoteQueueWriteChecks(input: {
  remote: Pick<RemoteTerminalProviderClient, 'queueOwner'>
  source(providerId: string): string | undefined
}) {
  const current = ({ lease }: NativeRemoteQueueLease, {
    selection,
    owner,
  }: { selection: NativeQueueReplaySelection; owner: NativeQueueOwner }) => {
    const actual = input.remote.queueOwner(selection)
    return input.source(selection.providerId) === 'remote' && actual?.id === owner.id
      && (lease.current ? lease.current() : actual.generation === owner.generation)
  }
  return {
    currentLeaseForWrite: current,
    async validateLeaseForWrite(lease: NativeRemoteQueueLease, target: {
      selection: NativeQueueReplaySelection
      owner: NativeQueueOwner
    }) {
      return current(lease, target) && await lease.lease.validate() && current(lease, target)
    },
  }
}
