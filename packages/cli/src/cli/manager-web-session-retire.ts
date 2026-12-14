import type { ServerResponse } from 'node:http'
import type { PluginManagementRpcOperation } from '../launcher/management-rpc.js'
import type { ManagerBootstrapEntries } from './manager-bootstrap-entries.js'
import type { ManagerLifecyclePolls } from './manager-lifecycle-polls.js'
import type { ManagerObservationPolls } from './manager-observation-polls.js'
import type { ManagerOwner } from './manager-owner.js'
import type { ManagerRendererGatewayProof } from './manager-renderer-gateway.js'
import type { createManagerRendererGraphSession } from './manager-renderer-graph-session.js'
import type { ManagerSessionResumeGrants } from './manager-session-resume.js'
import { managerWebObject as object } from './manager-web-http.js'
import type { ManagerSessionTerminationReason, ManagerWebStreamController } from './manager-web-stream.js'

const retirementTimeoutMs = 15_000

export interface RetirableBrowserSession {
  readonly id: string
  readonly timer: NodeJS.Timeout
  readonly controller: AbortController
  readonly managedServicesUsed: boolean
  readonly channelCredentialsUsed: boolean
  readonly managedServicesStateful: boolean
  readonly channelCredentialsStateful: boolean
  readonly rendererOpenAttempted?: boolean
  readonly observations?: ManagerObservationPolls
  readonly lifecyclePolls?: ManagerLifecyclePolls
  readonly graphs?: ReturnType<typeof createManagerRendererGraphSession>
  readonly resources?: Set<ServerResponse>
  readonly rendererBundle?: Promise<{ readonly bundle: Buffer; readonly brotli: Buffer }>
}

export interface ClosedSessionRecord {
  readonly deadline: number
  readonly retired: Promise<boolean>
  terminationReason?: ManagerSessionTerminationReason
}

export function createManagerWebSessionRetirer<T extends RetirableBrowserSession>(input: {
  readonly owner: ManagerOwner
  readonly rendererGateway: ManagerRendererGatewayProof | undefined
  readonly sessions: Map<string, T>
  readonly resumes: ManagerSessionResumeGrants
  readonly getBootstraps: () => ManagerBootstrapEntries
  readonly getStreamControllers: () => readonly (ManagerWebStreamController | undefined)[]
}) {
  const closedSessions = new Map<string, ClosedSessionRecord>()

  const retireSession = async (
    token: string,
    preserveResume = false,
    preserveBootstrap = false,
    preserveResumeExchange = false,
    terminationReason?: ManagerSessionTerminationReason,
  ): Promise<boolean> => {
    if (!preserveResumeExchange) input.resumes.finalizeSession(token)
    const session = input.sessions.get(token)
    if (!session) {
      const closedEntry = closedSessions.get(token)
      if (closedEntry && terminationReason && !closedEntry.terminationReason) {
        closedEntry.terminationReason = terminationReason
      }
      return await closedEntry?.retired ?? false
    }
    if (!preserveBootstrap) input.getBootstraps().finalizeSession(token)
    input.sessions.delete(token)
    clearTimeout(session.timer)
    session.controller.abort()
    session.observations?.close()
    session.lifecyclePolls?.close()
    session.graphs?.close()
    for (const stream of input.getStreamControllers()) {
      stream?.closeSession(token, terminationReason)
    }
    for (const response of session.resources ?? []) response.destroy()
    void session.rendererBundle?.then(result => {
      result.bundle.fill(0)
      result.brotli.fill(0)
    }).catch(() => undefined)
    const retireKinds = [
      ...(session.managedServicesUsed
        ? [{ kind: 'manager-service-auth', stateful: session.managedServicesStateful, absent: 'OWNER_UNAVAILABLE' }]
        : []),
      ...(session.channelCredentialsUsed
        ? [{
          kind: 'manager-channel-credentials',
          stateful: session.channelCredentialsStateful,
          absent: 'CHANNEL_OWNER_UNAVAILABLE',
        }]
        : []),
    ]
    const retireOperations = retireKinds.map(({ kind, stateful, absent }) => {
      const operation = { kind, action: 'retire', sessionId: session.id }
      return input.owner.request(operation as unknown as PluginManagementRpcOperation, {
        timeoutMs: retirementTimeoutMs,
      }).then(result => {
        const value = object(result)
        return value?.status === 'retired'
          || !stateful && value?.status === 'unavailable' && value.code === absent
      })
    })
    if (session.rendererOpenAttempted && input.rendererGateway !== undefined) {
      retireOperations.push(
        input.owner.request({
          kind: 'manager-renderer',
          action: 'revoke',
          gateway: input.rendererGateway,
          browserSessionId: session.id,
        }, { timeoutMs: retirementTimeoutMs }).then(result => object(result)?.status === 'ok'),
      )
    }
    const retired = Promise.allSettled(retireOperations).then(results =>
      results.every(result => result.status === 'fulfilled' && result.value)
    )
    if (preserveResume) input.resumes.park(token, retired)
    else input.resumes.revoke(token)
    closedSessions.set(token, {
      deadline: Date.now() + 60_000,
      retired,
      ...(terminationReason ? { terminationReason } : {}),
    })
    while (closedSessions.size > 128) closedSessions.delete(closedSessions.keys().next().value!)
    return await retired
  }

  const getActiveTerminalReason = (token: string): ManagerSessionTerminationReason | undefined => {
    const entry = closedSessions.get(token)
    return entry && entry.deadline > Date.now() ? entry.terminationReason : undefined
  }

  return { closedSessions, retireSession, getActiveTerminalReason }
}
