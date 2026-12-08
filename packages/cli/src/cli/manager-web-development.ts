import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'

export type ManagerWebDevelopmentSession = { developmentSafeAt?: number; developmentSafe?: boolean }

/** Owner-bound local Web development revision feed; never enabled on public ingress. */
export interface ManagerWebDevelopmentSource {
  readonly currentRevision: () => string | undefined
  readonly subscribe?: (listener: (revision: string) => void) => () => void
}

const revisionPattern = /^[a-f0-9]{64}$/u

export class ManagerWebDevelopmentChannel {
  private readonly streams = new Set<() => void>()
  private closed = false

  constructor(private readonly source?: ManagerWebDevelopmentSource) {}

  private enabled(publicOrigin: string | undefined): boolean {
    if (publicOrigin !== undefined) return false
    return this.source !== undefined || Boolean(process.env.CORDISX_WEB_DEV_REVISION)
  }

  private async currentRevision(): Promise<string | undefined> {
    const live = this.source?.currentRevision()
    if (live !== undefined && revisionPattern.test(live)) return live
    const revisionFile = process.env.CORDISX_WEB_DEV_REVISION
    if (!revisionFile) return undefined
    const revision = (await readFile(revisionFile, 'utf8').catch(() => '')).trim()
    return revisionPattern.test(revision) ? revision : undefined
  }

  /** Only an explicitly enabled loopback development listener exposes these read-only values. */
  async read(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    publicOrigin: string | undefined,
    sessions: ReadonlyMap<string, ManagerWebDevelopmentSession>,
  ): Promise<boolean> {
    if (
      request.method !== 'GET' || !['/api/dev/revision', '/api/dev/safety', '/api/dev/events'].includes(url.pathname)
    ) {
      return false
    }
    if (!this.enabled(publicOrigin) || this.closed) {
      managerWebJson(response, 404, { error: 'NOT_FOUND' })
      return true
    }
    if (url.pathname === '/api/dev/revision') {
      const revision = await this.currentRevision()
      if (!revision) managerWebJson(response, 503, { error: 'DEV_NOT_READY' })
      else managerWebJson(response, 200, { revision })
      return true
    }
    if (url.pathname === '/api/dev/events') {
      if (this.streams.size >= 32) {
        managerWebJson(response, 503, { error: 'DEV_STREAM_LIMIT' })
        return true
      }
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      const sendRevision = (revision: string) => {
        if (!revisionPattern.test(revision) || response.destroyed || response.writableEnded) return
        response.write(`event: revision\ndata: ${JSON.stringify({ revision })}\n\n`)
      }
      const initial = await this.currentRevision()
      if (initial) sendRevision(initial)
      const unsubscribe = this.source?.subscribe?.(sendRevision)
      const keepalive = setInterval(() => {
        if (!response.destroyed && !response.writableEnded) response.write(': keepalive\n\n')
      }, 20_000)
      keepalive.unref?.()
      const cleanup = () => {
        clearInterval(keepalive)
        unsubscribe?.()
        this.streams.delete(closeStream)
      }
      const closeStream = () => {
        cleanup()
        if (!response.destroyed && !response.writableEnded) response.end()
      }
      this.streams.add(closeStream)
      request.once('close', cleanup)
      response.once('close', cleanup)
      return true
    }
    const now = Date.now()
    managerWebJson(response, 200, {
      safe: [...sessions.values()].every(session =>
        session.developmentSafe === true && (session.developmentSafeAt ?? 0) > now - 4_000
      ),
    })
    return true
  }

  /** Caller has already authenticated the session and checked the request origin. */
  async write(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    publicOrigin: string | undefined,
    session: ManagerWebDevelopmentSession,
  ): Promise<boolean> {
    if (url.pathname !== '/api/dev/safety' || request.method !== 'POST') return false
    if (
      !this.enabled(publicOrigin) || this.closed
      || !request.headers['content-type']?.startsWith('application/json')
    ) {
      managerWebJson(response, 404, { error: 'NOT_FOUND' })
      return true
    }
    const value = managerWebObject(await managerWebBody(request).catch(() => undefined))
    if (!value || Object.keys(value).length !== 1 || typeof value.safe !== 'boolean') {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
    } else {
      session.developmentSafe = value.safe
      session.developmentSafeAt = Date.now()
      managerWebJson(response, 200, { ok: true })
    }
    return true
  }

  close(): void {
    this.closed = true
    for (const closeStream of [...this.streams]) closeStream()
    this.streams.clear()
  }
}
