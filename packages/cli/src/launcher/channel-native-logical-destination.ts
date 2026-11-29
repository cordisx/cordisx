import { isDeepStrictEqual } from 'node:util'
import { continuationStartMatches, workspaceSandboxOverrides } from './channel-continuation-config.js'
import type { ChannelNativeSessionsInput } from './channel-native-sessions-input.js'
import type { LogicalContinuationEvidence, LogicalContinuationRequest } from './logical-continuation-control.js'
import type { ChannelNativeSourceFence } from './channel-native-source-fence.js'
import { createLogicalNativeDestination } from './logical-continuation-native-create.js'
import { logicalHistoryContentVersion } from './logical-continuation-snapshot.js'
import { logicalPresentation, placeLogicalDestination } from './logical-continuation-presentation.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** Create and verify a destination under the existing native source fence. */
export async function createChannelLogicalDestination(args: {
  input: ChannelNativeSessionsInput
  request: LogicalContinuationRequest
  evidence: LogicalContinuationEvidence
  fence?: ChannelNativeSourceFence
  available?: (threadId: string) => boolean
  nativeRequest?: ChannelNativeSessionsInput['nativeRequest']
  supportsCrossProviderFork: (target: { providerId: string; model: string }) => Promise<boolean>
}) {
  const { input, request, evidence, fence, available, nativeRequest, supportsCrossProviderFork } = args
  const native = nativeRequest ? { ...input, nativeRequest } : input
  const source = await logicalPresentation(native, request.source.sessionId).catch(() => undefined)
  if (!source) return { state: 'rejected' as const, code: 'SOURCE_PRESENTATION_UNAVAILABLE' }
  const crossProviderFork = request.mode === 'fork'
    && (request.target.providerId !== evidence.sourceConfiguration.providerId
      || request.target.model !== evidence.sourceConfiguration.model)
  const crossProviderReady = crossProviderFork && await supportsCrossProviderFork(request.target)
  if (crossProviderFork && !crossProviderReady) return { state: 'rejected' as const, code: 'NATIVE_MODE_UNAVAILABLE' }
  const result = await createLogicalNativeDestination(
    native,
    request,
    evidence,
    fence ? (threadId, params) => fence.allowFork(threadId, params) : undefined,
    source.projectId,
    crossProviderReady,
  )
  if (result.state !== 'created' || !result.confirmed) return result
  if (!fence || !available) return { ...result, confirmed: false }
  const destination = result.destination.sessionId, releaseTarget = fence.beginMigration(destination)
  if (!releaseTarget) return { ...result, confirmed: false }
  let retained = false
  try {
    if (!available(destination)) return { ...result, confirmed: false }
    // Naming is a durable native mutation; preserve project and explicit section order as well.
    if (
      !await placeLogicalDestination(native, fence, request.source.sessionId, destination, source, available, [
        evidence.sourceConfiguration.providerId,
        request.target.providerId,
      ])
    ) {
      return { ...result, confirmed: false }
    }
    if (!available(destination)) return { ...result, confirmed: false }
    const observe = input.configuration?.captureObservation(destination)
    const sandbox = evidence.sourceConfiguration.permissions
      ? undefined
      : workspaceSandboxOverrides(evidence.sourceConfiguration.sandbox, evidence.sourceConfiguration.cwd)
    const resumed = object(
      await native.nativeRequest(
        'thread/resume',
        fence.allowOwned('thread/resume', destination, {
          threadId: destination,
          excludeTurns: true,
          ...(sandbox ? { cwd: evidence.sourceConfiguration.cwd, sandbox: 'workspace-write', config: sandbox } : {}),
        }),
      ),
    )
    if (
      object(resumed.thread).id !== result.destination.sessionId
      || !continuationStartMatches(resumed, { ...evidence.sourceConfiguration, ...request.target })
    ) {
      return { ...result, confirmed: false }
    }
    await observe?.(resumed)
    if (request.mode === 'fork') {
      if (
        await logicalHistoryContentVersion(native, request.source)
          !== await logicalHistoryContentVersion(native, result.destination)
      ) return { ...result, confirmed: false }
    }
    // Creation defaults are not sticky. Preserve the source execution choices on the first and later turns.
    const execution = input.execution
    if (!execution || !available(destination)) return { ...result, confirmed: false }
    const current = execution.read('local', result.destination.sessionId)
    if (current?.override) return { ...result, confirmed: false }
    const saved = await execution.set(
      'local',
      result.destination.sessionId,
      evidence.sourceConfiguration.execution,
      current?.revision ?? 0,
    )
    if (!isDeepStrictEqual(saved.override, evidence.sourceConfiguration.execution) || !available(destination)) {
      return { ...result, confirmed: false }
    }
    // A confirmed fork is a new native selection, not a rename of the old provider.
    // Persist it before binding so a later cold resume cannot fall back to the source.
    await execution.recordModelSelection(destination, request.target)
    if (!available(destination)) return { ...result, confirmed: false }
    if (
      input.configuration && !await input.configuration.inheritVerifiedProject(
        request.source.sessionId,
        destination,
        evidence.sourceConfiguration,
        () => available(destination),
      )
    ) return { ...result, confirmed: false }
    retained = true
    return { ...result, confirmed: true, releaseTarget }
  } catch {
    return { ...result, confirmed: false }
  } finally {
    if (!retained) releaseTarget()
  }
}
