import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  isGuestBlockedApiPath,
  LOCAL_OWNER_PRINCIPAL,
  type ManagerPrincipal,
} from '../packages/cli/src/cli/manager-auth-principal.js'
import {
  createManagerWebQuotaServices,
  handleManagerWebQuotaRoutes,
} from '../packages/cli/src/cli/manager-web-quota-routes.js'
import { QuotaService } from '../packages/cli/src/quota/service.js'
import { RuntimeProfilesService } from '../packages/cli/src/quota/runtime-profiles-service.js'

const tempDirs: string[] = []
async function makeHomeDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-profiles-'))
  tempDirs.push(dir)
  await writeFile(path.join(dir, 'config.json'), JSON.stringify(createDefaultHomeConfig()))
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function makeFakeChild() {
  const emitter = new EventEmitter() as EventEmitter & {
    stdout: PassThrough
    stderr: PassThrough
    kill: ReturnType<typeof vi.fn>
  }
  emitter.stdout = new PassThrough()
  emitter.stderr = new PassThrough()
  emitter.kill = vi.fn()
  return emitter as unknown as ChildProcess & {
    stdout: PassThrough
    stderr: PassThrough
    kill: ReturnType<typeof vi.fn>
  }
}

async function invokeRoute(params: {
  readonly method: string
  readonly urlPath: string
  readonly body?: unknown
  readonly principal: ManagerPrincipal
  readonly canManageModels?: boolean
  readonly quotaServices: ReturnType<typeof createManagerWebQuotaServices>
}): Promise<{ readonly handled: boolean; readonly status: number; readonly json: unknown }> {
  const socket = new PassThrough()
  const req = new IncomingMessage(socket as never)
  req.method = params.method
  req.url = params.urlPath
  req.headers = { 'content-type': 'application/json' }
  if (params.body !== undefined) {
    req.push(JSON.stringify(params.body))
  }
  req.push(null)

  const res = new ServerResponse(req)
  const chunks: Buffer[] = []
  let ended = false
  res.write = ((chunk: Buffer | string) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    return true
  }) as typeof res.write
  res.end = ((chunk?: Buffer | string) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    ended = true
    return res
  }) as typeof res.end
  Object.defineProperty(res, 'writableEnded', { get: () => ended, configurable: true })

  const handled = await handleManagerWebQuotaRoutes({
    request: req,
    response: res,
    url: new URL(params.urlPath, 'http://127.0.0.1:19646'),
    principal: params.principal,
    canManageModels: params.canManageModels,
    quotaServices: params.quotaServices,
    activeSession: () => true,
    revoked: () => {},
  })
  const text = Buffer.concat(chunks).toString('utf8')
  return {
    handled,
    status: res.statusCode,
    json: text ? JSON.parse(text) : undefined,
  }
}

describe('RuntimeProfilesService', () => {
  it('supports CRUD, validates slug, creates 0700 isolated dir, and protects default profile', async () => {
    const homeDir = await makeHomeDir()
    const svc = new RuntimeProfilesService({ homeDir, userHomeDir: homeDir, env: {} })

    await expect(svc.createProfile({ id: 'Bad Slug!', displayName: 'Bad', dataMode: 'host-isolated' }))
      .rejects.toThrow(/Profile ID/)

    const created = await svc.createProfile({
      id: 'work-2',
      displayName: 'Work Account',
      dataMode: 'host-isolated',
    })
    expect(created).toMatchObject({
      runtime: 'codex',
      id: 'work-2',
      displayName: 'Work Account',
      dataMode: 'host-isolated',
      isDefault: false,
    })

    const codexHome = path.join(homeDir, 'apps', 'codex', 'profiles', 'work-2', 'codex-home')
    const info = await stat(codexHome)
    expect(info.isDirectory()).toBe(true)
    expect(info.mode & 0o777).toBe(0o700)

    await expect(svc.createProfile({ id: 'work-2', displayName: 'Dup', dataMode: 'host-isolated' }))
      .rejects.toThrow(/already exists/)

    await expect(svc.deleteProfile('codex', 'default')).rejects.toThrow(/default/)

    const switched = await svc.setDefaultProfile('codex', 'work-2')
    expect(switched.isDefault).toBe(true)
    await expect(svc.deleteProfile('codex', 'work-2')).rejects.toThrow(/active default/)

    await svc.setDefaultProfile('codex', 'default')
    await svc.deleteProfile('codex', 'work-2')
    const list = await svc.listProfiles({ includeQuotas: false })
    expect(list.filter(p => p.runtime === 'codex').map(p => p.id)).toEqual(['default'])
  })

  it('captures device login URL and code and invalidates quota cache on success', async () => {
    const homeDir = await makeHomeDir()
    const quotaService = new QuotaService({
      homeDir,
      userHomeDir: homeDir,
      env: {},
      fetchFn: vi.fn(async () => new Response('{}', { status: 200 })),
      readKeychain: async () => undefined,
      execCommand: async () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      },
    })
    const invalidateSpy = vi.spyOn(quotaService, 'invalidate')
    const fakeChild = makeFakeChild()
    const spawnLogin = vi.fn(() => ({ process: fakeChild }))
    const svc = new RuntimeProfilesService({
      homeDir,
      userHomeDir: homeDir,
      env: {},
      quotaService,
      spawnLogin,
    })

    await svc.createProfile({ id: 'second', displayName: 'Second', dataMode: 'host-isolated' })
    const started = await svc.startProfileLogin('codex', 'second')
    expect(started.state).toBe('starting')
    expect(spawnLogin).toHaveBeenCalledWith(
      'codex',
      ['login', '--device-auth'],
      expect.objectContaining({
        env: expect.objectContaining({
          CODEX_HOME: path.join(homeDir, 'apps', 'codex', 'profiles', 'second', 'codex-home'),
        }),
      }),
    )

    fakeChild.stdout.emit(
      'data',
      Buffer.from('Open https://auth.openai.com/codex/device and enter code ABCD-1234\n'),
    )
    const awaiting = svc.getProfileLoginStatus('codex', 'second')
    expect(awaiting.state).toBe('awaiting-user')
    expect(awaiting.verificationUrl).toBe('https://auth.openai.com/codex/device')
    expect(awaiting.userCode).toBe('ABCD-1234')

    fakeChild.emit('close', 0)
    const done = svc.getProfileLoginStatus('codex', 'second')
    expect(done.state).toBe('succeeded')
    expect(invalidateSpy).toHaveBeenCalled()
    svc.close()
  })
})

describe('manager-web quota HTTP routes & RBAC', () => {
  it('blocks guest principals at both allowlist and route level', async () => {
    expect(isGuestBlockedApiPath('/api/quotas')).toBe(true)
    expect(isGuestBlockedApiPath('/api/quotas/history')).toBe(true)
    expect(isGuestBlockedApiPath('/api/runtime-profiles')).toBe(true)
    expect(isGuestBlockedApiPath('/api/runtime-profiles/codex/work')).toBe(true)
    expect(isGuestBlockedApiPath('/api/model-services/deepseek/quota')).toBe(true)

    const homeDir = await makeHomeDir()
    const quotaServices = createManagerWebQuotaServices({ homeDir, env: {} })!
    const guest: ManagerPrincipal = {
      kind: 'guest',
      shareId: 's1',
      role: 'viewer',
      scope: { kind: 'session', providerId: 'codex', remoteSessionId: 'r1', allowLiveStream: false },
    }
    const res = await invokeRoute({
      method: 'GET',
      urlPath: '/api/quotas',
      principal: guest,
      quotaServices,
    })
    expect(res.handled).toBe(true)
    expect(res.status).toBe(403)
    quotaServices.close()
  })

  it('allows non-admin member to read quotas and blocks mutations with 403', async () => {
    const homeDir = await makeHomeDir()
    const quotaService = new QuotaService({
      homeDir,
      userHomeDir: homeDir,
      env: {},
      fetchFn: vi.fn(async () => new Response('{}', { status: 200 })),
      readKeychain: async () => undefined,
      execCommand: async () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      },
    })
    const runtimeProfilesService = new RuntimeProfilesService({
      homeDir,
      userHomeDir: homeDir,
      env: {},
      quotaService,
    })
    const quotaServices = createManagerWebQuotaServices({ homeDir, quotaService, runtimeProfilesService })!
    const member: ManagerPrincipal = {
      kind: 'member',
      accountId: 'acc-1',
      role: 'viewer',
      displayName: 'Reader',
    }

    const getQuotas = await invokeRoute({
      method: 'GET',
      urlPath: '/api/quotas',
      principal: member,
      canManageModels: false,
      quotaServices,
    })
    expect(getQuotas.status).toBe(200)

    const getProfiles = await invokeRoute({
      method: 'GET',
      urlPath: '/api/runtime-profiles',
      principal: member,
      canManageModels: false,
      quotaServices,
    })
    expect(getProfiles.status).toBe(200)

    const deniedCreate = await invokeRoute({
      method: 'POST',
      urlPath: '/api/runtime-profiles',
      body: { id: 'team', displayName: 'Team', dataMode: 'host-isolated' },
      principal: member,
      canManageModels: false,
      quotaServices,
    })
    expect(deniedCreate.status).toBe(403)

    const allowedCreate = await invokeRoute({
      method: 'POST',
      urlPath: '/api/runtime-profiles',
      body: { id: 'team', displayName: 'Team', dataMode: 'host-isolated' },
      principal: LOCAL_OWNER_PRINCIPAL,
      canManageModels: true,
      quotaServices,
    })
    expect(allowedCreate.status).toBe(201)

    const setDef = await invokeRoute({
      method: 'POST',
      urlPath: '/api/runtime-profiles/codex/team/default',
      principal: LOCAL_OWNER_PRINCIPAL,
      canManageModels: true,
      quotaServices,
    })
    expect(setDef.status).toBe(200)

    const providerQuota = await invokeRoute({
      method: 'GET',
      urlPath: '/api/model-services/opencode-go/quota',
      principal: member,
      canManageModels: false,
      quotaServices,
    })
    expect(providerQuota.status).toBe(200)

    const badHistory = await invokeRoute({
      method: 'GET',
      urlPath: '/api/quotas/history',
      principal: member,
      canManageModels: false,
      quotaServices,
    })
    expect(badHistory.status).toBe(400)

    const okHistory = await invokeRoute({
      method: 'GET',
      urlPath: '/api/quotas/history?entryId=runtime%3Acodex%3Adefault',
      principal: member,
      canManageModels: false,
      quotaServices,
    })
    expect(okHistory.status).toBe(200)
    expect(okHistory.json).toMatchObject({ entryId: 'runtime:codex:default', points: [] })

    const fastProfiles = await invokeRoute({
      method: 'GET',
      urlPath: '/api/runtime-profiles?includeQuotas=0',
      principal: member,
      canManageModels: false,
      quotaServices,
    })
    expect(fastProfiles.status).toBe(200)
    expect(fastProfiles.json).toMatchObject({ cached: false, stale: false })
    expect(Array.isArray((fastProfiles.json as { profiles?: unknown[] }).profiles)).toBe(true)
    expect((getProfiles.json as { cached?: boolean; stale?: boolean }).cached).toBeDefined()
    expect((getProfiles.json as { cached?: boolean; stale?: boolean }).stale).toBeDefined()

    quotaServices.close()
  })

  it('persists quota snapshot to disk and serves stale cache immediately on cold restart with allowStale', async () => {
    const homeDir = await makeHomeDir()
    const firstService = new QuotaService({
      homeDir,
      userHomeDir: homeDir,
      env: {},
      fetchFn: vi.fn(async () => new Response('{}', { status: 200 })),
      readKeychain: async () => undefined,
      execCommand: async () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      },
      now: () => new Date('2026-12-22T06:00:00Z'),
    })
    const initial = await firstService.getSnapshot()
    expect(initial.cached).toBe(false)
    expect(initial.entries.length).toBeGreaterThan(0)

    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>(resolve => {
      releaseRefresh = resolve
    })
    const secondService = new QuotaService({
      homeDir,
      userHomeDir: homeDir,
      env: {},
      fetchFn: vi.fn(async () => {
        await refreshGate
        return new Response('{}', { status: 200 })
      }),
      readKeychain: async () => undefined,
      execCommand: async () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      },
      now: () => new Date('2026-12-22T06:30:00Z'),
    })
    const stale = await secondService.getSnapshot({ allowStale: true })
    expect(stale.cached).toBe(true)
    expect(stale.stale).toBe(true)
    expect(stale.entries.length).toBe(initial.entries.length)
    releaseRefresh()
    await secondService.getSnapshot()
  })
})
