import type { FetchLike } from './http-client.js'
import { isSafeSshHostAlias, type SshConfigHostEntry } from './ssh-config-parser.js'
import {
  buildHttpEndpointUrl,
  buildSshProbeArgs,
  deduplicateSshHostProbes,
  getRemoteCordisxProbeScript,
  parseRemoteCordisxProbeInstances,
  spawnSshCommand,
  type SshCordisxProbeResult,
  type SshProbeRunner,
  tryParseJsonObject,
} from './ssh-discovery-probe.js'

const DEFAULT_CONNECT_TIMEOUT_SEC = 4
const DEFAULT_HTTP_PROBE_TIMEOUT_MS = 1_500

export interface HttpMeshPortProbeResult {
  readonly hostName: string
  readonly port: number
  readonly endpointUrl: string
  readonly reachable: boolean
  readonly verified: boolean
  readonly reason?: string
  readonly probeDurationMs: number
}

export type HttpMeshPortProbeRunner = (input: {
  readonly hostName: string
  readonly port: number
  readonly timeoutMs: number
}) => Promise<HttpMeshPortProbeResult>

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.min(16, Math.trunc(maxConcurrency)))
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runNext = async () => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current]!, current)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runNext()))
  return results
}

/**
 * Direct HTTP custom-port probe against a host's `/mesh/v1/pair/join` endpoint.
 * A live CordisX Mesh HTTP server responds `401` with `{ ok: false, error: 'UNAUTHORIZED', reason: 'invalid-join-schema' }`.
 */
export async function probeHttpMeshPort(input: {
  readonly hostName: string
  readonly port: number
  readonly timeoutMs?: number
  readonly fetch?: FetchLike
  readonly now?: () => number
}): Promise<HttpMeshPortProbeResult> {
  const now = input.now ?? Date.now
  const startedAt = now()
  const endpointUrl = buildHttpEndpointUrl(input.hostName, input.port)
  const fetchImpl = input.fetch ?? globalThis.fetch.bind(globalThis)
  const timeoutMs = Math.max(200, Math.min(10_000, Math.trunc(input.timeoutMs ?? DEFAULT_HTTP_PROBE_TIMEOUT_MS)))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()

  try {
    const res = await fetchImpl(`${endpointUrl}/mesh/v1/pair/join`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json; charset=utf-8',
      },
      body: '{}',
      signal: controller.signal,
    })
    const text = await res.text().catch(() => '')
    const parsed = tryParseJsonObject(text)
    const reason = typeof parsed?.reason === 'string' ? parsed.reason : undefined
    const isCordisxMesh = parsed !== null
      && parsed.ok === false
      && (
        (res.status === 401
          && parsed.error === 'UNAUTHORIZED'
          && (reason === 'invalid-join-schema' || reason === 'mesh-uninitialized'))
        || (res.status === 403 && typeof reason === 'string' && reason.includes('join'))
      )
    return {
      hostName: input.hostName,
      port: input.port,
      endpointUrl,
      reachable: true,
      verified: isCordisxMesh,
      ...(reason ? { reason } : {}),
      probeDurationMs: Math.max(0, now() - startedAt),
    }
  } catch (error) {
    return {
      hostName: input.hostName,
      port: input.port,
      endpointUrl,
      reachable: false,
      verified: false,
      reason: error instanceof Error ? error.message : 'HTTP probe failed',
      probeDurationMs: Math.max(0, now() - startedAt),
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function probeSshHostCordisxInstances(
  entry: SshConfigHostEntry,
  options: {
    readonly connectTimeoutSec?: number
    readonly timeoutMs?: number
    readonly enableProcessDiscovery?: boolean
    readonly now?: () => number
    readonly runSshProbe?: SshProbeRunner
  } = {},
): Promise<readonly SshCordisxProbeResult[]> {
  const now = options.now ?? Date.now
  const startedAt = now()
  if (!isSafeSshHostAlias(entry.hostAlias)) {
    return [{
      hostAlias: entry.hostAlias,
      reachable: false,
      verified: false,
      probeState: 'ssh-unreachable',
      reasonCode: 'invalid-host-alias',
      reason: 'Invalid SSH host alias',
      probeDurationMs: 0,
    }]
  }
  const enableProcessDiscovery = options.enableProcessDiscovery ?? true
  const script = getRemoteCordisxProbeScript(enableProcessDiscovery)
  const args = buildSshProbeArgs(
    entry.hostAlias,
    options.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC,
    enableProcessDiscovery,
  )
  const timeoutMs = options.timeoutMs ?? 12_000
  const runner = options.runSshProbe
    ?? (input => spawnSshCommand({ args: input.args, timeoutMs: input.timeoutMs }))

  try {
    const execOutput = await runner({
      hostAlias: entry.hostAlias,
      entry,
      args,
      script,
      timeoutMs,
    })
    return parseRemoteCordisxProbeInstances(
      entry.hostAlias,
      execOutput,
      Math.max(0, now() - startedAt),
      entry.hostName,
    )
  } catch (error) {
    return [{
      hostAlias: entry.hostAlias,
      reachable: false,
      verified: false,
      probeState: 'ssh-unreachable',
      reasonCode: 'ssh-unreachable',
      reason: error instanceof Error ? error.message : 'SSH probe failed',
      probeDurationMs: Math.max(0, now() - startedAt),
    }]
  }
}

export async function probeHostWithCustomPorts(
  entry: SshConfigHostEntry,
  probePorts: readonly number[],
  options: {
    readonly connectTimeoutSec?: number
    readonly timeoutMs?: number
    readonly httpProbeTimeoutMs?: number
    readonly enableProcessDiscovery?: boolean
    readonly now: () => number
    readonly fetch?: FetchLike
    readonly runSshProbe?: SshProbeRunner
    readonly probeHttpPort?: HttpMeshPortProbeRunner
  },
): Promise<readonly SshCordisxProbeResult[]> {
  const httpRunner: HttpMeshPortProbeRunner = options.probeHttpPort
    ?? (input =>
      probeHttpMeshPort({
        hostName: input.hostName,
        port: input.port,
        timeoutMs: input.timeoutMs,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        now: options.now,
      }))

  const httpTimeoutMs = options.httpProbeTimeoutMs ?? DEFAULT_HTTP_PROBE_TIMEOUT_MS
  const [sshProbes, httpResults] = await Promise.all([
    probeSshHostCordisxInstances(entry, {
      ...(options.connectTimeoutSec !== undefined ? { connectTimeoutSec: options.connectTimeoutSec } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.enableProcessDiscovery !== undefined
        ? { enableProcessDiscovery: options.enableProcessDiscovery }
        : {}),
      now: options.now,
      ...(options.runSshProbe ? { runSshProbe: options.runSshProbe } : {}),
    }),
    probePorts.length > 0
      ? mapWithConcurrency(probePorts, 8, port =>
        httpRunner({
          hostName: entry.hostName,
          port,
          timeoutMs: httpTimeoutMs,
        }))
      : Promise.resolve([] as HttpMeshPortProbeResult[]),
  ])

  const merged: SshCordisxProbeResult[] = [...sshProbes]
  const verifiedHttpHits = httpResults.filter(hit => hit.verified)

  for (const hit of verifiedHttpHits) {
    const existingIdx = merged.findIndex(item => item.verified && item.webPort === hit.port)
    if (existingIdx >= 0) {
      const existing = merged[existingIdx]!
      merged[existingIdx] = {
        ...existing,
        httpReachable: true,
        endpointUrl: existing.endpointUrl ?? hit.endpointUrl,
      }
    } else {
      merged.push({
        hostAlias: entry.hostAlias,
        reachable: true,
        verified: true,
        probeState: 'ready',
        reasonCode: 'ok',
        reason: 'CordisX Mesh HTTP service detected on custom port',
        status: 'ready',
        webPort: hit.port,
        endpointUrl: hit.endpointUrl,
        discoverySource: 'http-probe',
        httpReachable: true,
        probeDurationMs: hit.probeDurationMs,
      })
    }
  }

  const deduped = deduplicateSshHostProbes(merged)
  const verified = deduped.filter(item => item.verified)
  if (verified.length > 0) return verified
  return deduped.length > 0 ? [deduped[0]!] : []
}
