import { createHash } from 'node:crypto'
import path from 'node:path'
import type { ServiceContinuationAcpTargets } from './service-continuation-acp-targets.js'
import { defaultCodexContinuationConfiguration } from './service-continuation-external-helper.js'
import type { CordisXPlatformContinuationSessionRefV1 } from '../platform-continuation.js'
import { computeSourceVersion, type PlatformContinuationNativeTurn } from '../launcher/platform-continuation-history.js'
import {
  holdPlatformAcpSource,
  notePlatformAcpTargetDispatch,
  recoverPlatformAcpSource,
} from '../launcher/platform-acp-source-fence.js'
import {
  platformContinuationSessionKey,
  type PlatformContinuationStore,
} from '../launcher/platform-continuation-store.js'

type Target = NonNullable<ReturnType<ServiceContinuationAcpTargets['get']>>
type WebSourceProof = (source: CordisXPlatformContinuationSessionRefV1, model: string) => Promise<string | undefined>

/** Only an ordinary Web-created, observed Claude session can supply its Platform text projection. */
export class ServiceContinuationAcpSources {
  private readonly active = new Map<string, { current: () => boolean }>()
  constructor(
    private readonly targets: ServiceContinuationAcpTargets,
    private readonly journal: () => Promise<PlatformContinuationStore>,
    private readonly proof?: WebSourceProof,
  ) {}

  async read(source: CordisXPlatformContinuationSessionRefV1) {
    const target = this.targets.get(source.providerId)
    if (target?.runtime !== 'claude-code' || !this.proof) return
    const owner = target.owner, id = source.remoteSessionId
    const held = this.active.get(platformContinuationSessionKey(source))
    const observation = owner.runtime.platformSourceObservation(id, held?.current() === true)
    if (!observation) return
    const authority = await this.proof(source, observation.session.model)
    if (
      !authority || authority !== observation.sourceRoute || this.targets.get(source.providerId) !== target
      || !observation.current()
    ) return
    const session = observation.session
    const rows = Object.values(owner.store.snapshot().externalTurns ?? {}).filter(row => row.sessionId === id)
    // Bound the projection before materializing text in a disclosure, version, or history page.
    if (
      rows.length > 1024
      || rows.reduce((n, row) => n + (row.inputText?.length ?? 0) + (row.text?.length ?? 0), 0) > 1024 * 1024
    ) return
    const turns: PlatformContinuationNativeTurn[] = rows.map(row => ({
      id: row.id,
      status: row.state,
      items: [
        ...(row.inputText ? [{ type: 'userMessage', content: [{ type: 'text', text: row.inputText }] }] : []),
        ...(row.text ? [{ type: 'agentMessage', text: row.text }] : []),
      ],
    }))
    const configFingerprint = createHash('sha256').update(JSON.stringify([
      authority,
      observation.fingerprint,
      observation.observationId,
      session.nativeId,
      session.creationOperationId,
      session.effort ?? null,
    ])).digest('hex')
    const snapshot = {
      cwd: session.cwd,
      modelId: session.model,
      status: 'active' as const,
      turns,
      configFingerprint,
      hasActiveOrUncertainWork: observation.busy()
        || rows.some(row => row.state !== 'completed' && row.state !== 'failed'),
      eligible: ['codex', 'agy', 'claude-code', 'aiden'],
      ...(path.isAbsolute(session.cwd)
        ? {
          codexConfiguration: defaultCodexContinuationConfiguration({
            cwd: session.cwd,
            providerId: source.providerId,
            model: session.model,
          }),
        }
        : {}),
      // The ACP ledger does not persist the full native transcript.
      extraOmissions: ['unsupported', 'attachment', 'raw-reasoning', 'encrypted-reasoning'] as const,
    }
    return { ...snapshot, sourceVersion: computeSourceVersion({ session: source, ...snapshot }) }
  }

  async withFence<T>(
    source: CordisXPlatformContinuationSessionRefV1,
    operationId: string,
    execute: (current: () => boolean) => Promise<T>,
    unavailable: () => T,
  ): Promise<T> {
    const target = this.targets.get(source.providerId), id = source.remoteSessionId
    if (!target || target.runtime !== 'claude-code' || !this.proof) return unavailable()
    const ledger = await this.journal()
    // A durable reservation is immutable and the controller checks the full actor/request on replay.
    if ((await ledger.load()).operations[operationId]) {
      return await execute(() => this.targets.get(source.providerId) === target)
    }
    const claim = target.owner.runtime.claimPlatformSource(id)
    if (!claim) return unavailable()
    const current = () => claim.current() && this.targets.get(source.providerId) === target
    const key = platformContinuationSessionKey(source)
    try {
      if (await this.proof(source, claim.session.model) !== claim.sourceRoute || !current()) return unavailable()
      await holdPlatformAcpSource(
        target.owner.store,
        id,
        source.providerId,
        operationId,
        claim.session.nativeId!,
        ledger,
        current,
      )
      this.active.set(key, { current })
      return await execute(current)
    } finally {
      this.active.delete(key)
      try {
        await recoverPlatformAcpSource(
          target.owner.store,
          ledger,
          id,
          () => this.targets.get(source.providerId) === target,
        )
      } finally {
        claim.release()
      }
    }
  }

  async recover(target: Target) {
    const holds = target.owner.store.snapshot().platformContinuationSourceFencesV1
    if (!holds) return
    const ledger = await this.journal()
    for (const id of Object.keys(holds)) {
      await recoverPlatformAcpSource(
        target.owner.store,
        ledger,
        id,
        () => !target.owner.runtime.platformSourceClaimed(id),
      )
    }
  }

  async beforeTargetCreation(source: CordisXPlatformContinuationSessionRefV1, operationId: string) {
    const target = this.targets.get(source.providerId), held = this.active.get(platformContinuationSessionKey(source))
    if (!target || !held || !held.current()) throw Error('PLATFORM_ACP_SOURCE_FENCE_CHANGED')
    await notePlatformAcpTargetDispatch(target.owner.store, source.remoteSessionId, operationId, held.current)
  }
}
