import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isGuestBlockedApiPath,
  LOCAL_OWNER_PRINCIPAL,
  type ManagerPrincipal,
} from '../packages/cli/src/cli/manager-auth-principal.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import {
  handleManagerWebAttachmentHttp,
  WORKSPACE_GIT_CLONE_ENDPOINT,
  WORKSPACE_GIT_META_ENDPOINT,
} from '../packages/cli/src/cli/manager-web-attachments.js'
import {
  CONVERSATIONS_UI_CONFIG_NAMESPACE,
  LayeredConfigEngine,
  resolveLayeredConfig,
  validateUserLayerMutation,
} from '../packages/cli/src/config/layered-config.js'
import {
  type CordisXWorkspaceGitCloneRequest,
  type CordisXWorkspaceGitCloneResult,
  type CordisXWorkspaceGitMetaRequest,
  type CordisXWorkspaceGitMetaResult,
  installIndependentAttachmentBindings,
} from '../packages/cli/src/independent-manager/host-bindings-attachments.js'
import {
  cloneWorkspaceRepo,
  invalidateWorkspaceGitMetaCache,
  isAllowedCloneOriginUrl,
  MAX_WORKSPACE_GIT_META_PATHS,
  normalizeGitOriginKey,
  resolveWorkspaceGitMeta,
} from '../packages/cli/src/launcher/workspace-git.js'
import { handleMeshPeerHttpRoutes, MeshNodeService } from '../packages/cli/src/mesh/index.js'

const execFileAsync = promisify(execFile)
const cleanupQueue: Array<() => Promise<void>> = []

afterEach(async () => {
  invalidateWorkspaceGitMetaCache()
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop()!
    await fn().catch(() => undefined)
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  cleanupQueue.push(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'CordisX Test',
      GIT_AUTHOR_EMAIL: 'test@cordisx.dev',
      GIT_COMMITTER_NAME: 'CordisX Test',
      GIT_COMMITTER_EMAIL: 'test@cordisx.dev',
    },
  })
  return stdout.trim()
}

async function createSampleGitRepo(input: {
  readonly dir: string
  readonly originUrl?: string
  readonly branch?: string
}): Promise<string> {
  await mkdir(input.dir, { recursive: true })
  await runGit(input.dir, ['init', '-b', input.branch ?? 'main'])
  await writeFile(path.join(input.dir, 'README.md'), '# sample\n')
  await runGit(input.dir, ['add', 'README.md'])
  await runGit(input.dir, ['commit', '-m', 'initial'])
  if (input.originUrl) {
    await runGit(input.dir, ['remote', 'add', 'origin', input.originUrl])
  }
  return await realpath(input.dir)
}

/**
 * Create a real bare Git repository served over local dumb HTTP (`http://127.0.0.1:<port>/demo-repo.git`)
 * so `cloneWorkspaceRepo` can run a genuine `git clone -- http://...` without any scheme bypasses.
 */
async function startLocalBareRepoHttpServer(repoSlug = 'demo-repo'): Promise<{
  readonly originUrl: string
  readonly expectedOriginKey: string
}> {
  const root = await makeTempDir('cx-bare-http-')
  const bareDir = path.join(root, `${repoSlug}.git`)
  const seedDir = path.join(root, 'seed')
  await mkdir(bareDir, { recursive: true })
  await runGit(bareDir, ['init', '--bare', '-b', 'main'])
  await createSampleGitRepo({ dir: seedDir, branch: 'main' })
  await runGit(seedDir, ['remote', 'add', 'origin', bareDir])
  await runGit(seedDir, ['push', '-u', 'origin', 'main'])
  await runGit(bareDir, ['update-server-info'])

  const server = createServer(async (req, res) => {
    const rawPath = (req.url ?? '/').split('?', 1)[0] ?? '/'
    const prefix = `/${repoSlug}.git/`
    if (!rawPath.startsWith(prefix)) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    const rel = decodeURIComponent(rawPath.slice(prefix.length))
    if (rel.split('/').includes('..')) {
      res.writeHead(400)
      res.end('bad path')
      return
    }
    const filePath = path.join(bareDir, rel)
    try {
      const info = await stat(filePath)
      if (!info.isFile()) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      const data = await readFile(filePath)
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(data.length),
        connection: 'close',
      })
      res.end(data)
    } catch {
      res.writeHead(404, { connection: 'close' })
      res.end('not found')
    }
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  cleanupQueue.push(async () => {
    server.closeAllConnections?.()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const originUrl = `http://127.0.0.1:${port}/${repoSlug}.git`
  return {
    originUrl,
    expectedOriginKey: `127.0.0.1:${port}/${repoSlug}`,
  }
}

interface StartedWorkspaceMeshNode {
  readonly service: MeshNodeService
  readonly server: Server
  readonly origin: string
  readonly nodeId: string
}

async function startWorkspaceMeshNode(options: {
  readonly displayName: string
  readonly legacyStatus?: 404 | 501
}): Promise<StartedWorkspaceMeshNode> {
  const homeDir = await makeTempDir('cx-mesh-ws-git-')
  let origin = ''
  const service = new MeshNodeService({
    homeDir,
    autoInitIfPresent: false,
    includeGlobalCapabilities: false,
    disableBuiltinAdbAdapter: true,
    disableBuiltinCuaAdapter: true,
    getEndpoints: () => (origin ? [{ transport: 'lan-http', url: origin, priority: 10 }] : []),
  })

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (options.legacyStatus && (req.url ?? '').startsWith('/mesh/v1/workspaces/git-meta')) {
      res.writeHead(options.legacyStatus, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'UNSUPPORTED' }))
      return
    }
    if (await handleMeshPeerHttpRoutes({ request: req, response: res, service })) {
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  origin = `http://127.0.0.1:${port}`

  const identity = await service.init({ displayName: options.displayName })
  cleanupQueue.push(async () => {
    await service.close()
    server.closeAllConnections?.()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  return { service, server, origin, nodeId: identity.nodeId }
}

function makeMockJsonRequest(pathname: string, body: unknown): IncomingMessage {
  const serialized = JSON.stringify(body)
  const stream = Readable.from([Buffer.from(serialized, 'utf8')]) as unknown as IncomingMessage
  stream.method = 'POST'
  stream.url = pathname
  stream.headers = { 'content-type': 'application/json' }
  return stream
}

function makeMockResponse(): {
  readonly response: ServerResponse
  readonly status: () => number
  readonly body: () => unknown
} {
  let statusCode = 0
  let raw = ''
  const response = {
    writeHead(code: number) {
      statusCode = code
      return response
    },
    end(chunk?: string) {
      if (chunk) raw += chunk
      return response
    },
  } as unknown as ServerResponse
  return {
    response,
    status: () => statusCode,
    body: () => (raw ? JSON.parse(raw) : undefined),
  }
}

function makeFakeOwner(homeDir: string): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-ws-git',
    pid: process.pid,
    processStartedAt: '2026-12-18T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async () => ({ status: 'ok' }),
  }
}

const GUEST_PRINCIPAL: ManagerPrincipal = {
  kind: 'guest',
  shareId: 'share-1',
  role: 'viewer',
  scope: {
    kind: 'session',
    providerId: 'openai',
    remoteSessionId: 'sess-1',
    allowLiveStream: false,
  },
}

const MEMBER_PRINCIPAL: ManagerPrincipal = {
  kind: 'member',
  accountId: 'acc-member-1',
  role: 'member',
  displayName: 'Alice Member',
}

describe('Workspace Git Metadata, Safe Clone, Mesh P2P & Layered Config', () => {
  it('normalizes SSH, HTTPS, credentialed, query, and port variants into canonical gitOriginKey', () => {
    expect(normalizeGitOriginKey('git@github.com:CordisX/cordisx.git')).toBe('github.com/CordisX/cordisx')
    expect(normalizeGitOriginKey('https://user:secret@GitHub.COM/CordisX/cordisx.git?ref=main#top')).toBe(
      'github.com/CordisX/cordisx',
    )
    expect(normalizeGitOriginKey('ssh://git@github.com:22/CordisX/cordisx.git')).toBe('github.com/CordisX/cordisx')
    expect(normalizeGitOriginKey('https://github.com:443/CordisX/cordisx/')).toBe('github.com/CordisX/cordisx')
    expect(normalizeGitOriginKey('ssh://git@git.internal:2222/group/sub/repo.git')).toBe(
      'git.internal:2222/group/sub/repo',
    )
    expect(normalizeGitOriginKey('http://127.0.0.1:8080/org/repo.git')).toBe('127.0.0.1:8080/org/repo')

    // Invalid / disallowed forms
    expect(normalizeGitOriginKey('file:///tmp/repo.git')).toBeUndefined()
    expect(normalizeGitOriginKey('ext::sh -c id')).toBeUndefined()
    expect(normalizeGitOriginKey('https://github.com/org/repo with space')).toBeUndefined()
    expect(normalizeGitOriginKey('https://github.com/org/../escape')).toBeUndefined()
    expect(normalizeGitOriginKey('')).toBeUndefined()
  })

  it('strictly allowlists clone origin URL schemes and rejects dangerous schemes or option injection', () => {
    expect(isAllowedCloneOriginUrl('https://github.com/cordisx/cordisx.git')).toBe(true)
    expect(isAllowedCloneOriginUrl('http://127.0.0.1:8080/org/repo.git')).toBe(true)
    expect(isAllowedCloneOriginUrl('ssh://git@github.com/cordisx/cordisx.git')).toBe(true)
    expect(isAllowedCloneOriginUrl('git@github.com:cordisx/cordisx.git')).toBe(true)

    expect(isAllowedCloneOriginUrl('file:///tmp/repo.git')).toBe(false)
    expect(isAllowedCloneOriginUrl('ext::sh -c touch /tmp/pwn')).toBe(false)
    expect(isAllowedCloneOriginUrl('-u/tmp/evil')).toBe(false)
    expect(isAllowedCloneOriginUrl('--upload-pack=evil')).toBe(false)
    expect(isAllowedCloneOriginUrl('https://github.com/org/repo\n')).toBe(false)
    expect(isAllowedCloneOriginUrl('https://github.com/org/repo\u0000')).toBe(false)
    expect(isAllowedCloneOriginUrl('/local/path/repo')).toBe(false)
    expect(isAllowedCloneOriginUrl('git://github.com/org/repo.git')).toBe(false)
  })

  it('resolves git metadata for repos, subdirs, non-git dirs, missing dirs, dedupes, caps at 64, and caches', async () => {
    const root = await makeTempDir('cx-ws-git-meta-')
    const repoDir = await createSampleGitRepo({
      dir: path.join(root, 'my-repo'),
      originUrl: 'git@github.com:cordisx/sample.git',
      branch: 'feat/test',
    })
    const subDir = path.join(repoDir, 'nested', 'src')
    await mkdir(subDir, { recursive: true })
    const plainDir = path.join(root, 'plain-dir')
    await mkdir(plainDir, { recursive: true })
    const missingDir = path.join(root, 'does-not-exist')

    const items = await resolveWorkspaceGitMeta([repoDir, subDir, repoDir, plainDir, missingDir])
    expect(items).toHaveLength(4)

    expect(items[0]).toEqual({
      cwd: repoDir,
      isGitRepo: true,
      repoRoot: repoDir,
      originUrl: 'git@github.com:cordisx/sample.git',
      gitOriginKey: 'github.com/cordisx/sample',
      branch: 'feat/test',
      exists: true,
    })
    expect(items[1]).toEqual({
      cwd: subDir,
      isGitRepo: true,
      repoRoot: repoDir,
      originUrl: 'git@github.com:cordisx/sample.git',
      gitOriginKey: 'github.com/cordisx/sample',
      branch: 'feat/test',
      exists: true,
    })
    expect(items[2]).toEqual({
      cwd: plainDir,
      isGitRepo: false,
      exists: true,
    })
    expect(items[3]).toEqual({
      cwd: missingDir,
      isGitRepo: false,
      exists: false,
    })

    // Cache hit returns old branch until invalidated
    await runGit(repoDir, ['checkout', '-b', 'feat/other'])
    const cachedItems = await resolveWorkspaceGitMeta([repoDir])
    expect(cachedItems[0]?.branch).toBe('feat/test')
    invalidateWorkspaceGitMetaCache(repoDir)
    const freshItems = await resolveWorkspaceGitMeta([repoDir])
    expect(freshItems[0]?.branch).toBe('feat/other')

    // Caps at MAX_WORKSPACE_GIT_META_PATHS (64)
    const manyPaths = Array.from({ length: 80 }, (_, idx) => path.join(root, `missing-${idx}`))
    const capped = await resolveWorkspaceGitMeta(manyPaths)
    expect(capped).toHaveLength(MAX_WORKSPACE_GIT_META_PATHS)
  })

  it('clones a real bare repo, supports idempotent re-clone, detects conflicts, and rejects unsafe inputs', async () => {
    const bare = await startLocalBareRepoHttpServer('cordisx-demo')
    const fakeHome = await makeTempDir('cx-clone-home-')

    // 1. Scheme rejection
    const fileRes = await cloneWorkspaceRepo({
      originUrl: 'file:///tmp/anything',
      targetDir: '~/Projects',
      userHomeDir: fakeHome,
    })
    expect(fileRes).toMatchObject({ ok: false, code: 'invalid-origin' })

    const extRes = await cloneWorkspaceRepo({
      originUrl: 'ext::sh -c id',
      targetDir: '~/Projects',
      userHomeDir: fakeHome,
    })
    expect(extRes).toMatchObject({ ok: false, code: 'invalid-origin' })

    // 2. Traversal rejection in targetDir and repoName
    expect(
      await cloneWorkspaceRepo({
        originUrl: bare.originUrl,
        targetDir: '~/Projects/../escape',
        userHomeDir: fakeHome,
      }),
    ).toMatchObject({ ok: false, code: 'invalid-target' })
    expect(
      await cloneWorkspaceRepo({
        originUrl: bare.originUrl,
        targetDir: '~/Projects',
        repoName: '../evil',
        userHomeDir: fakeHome,
      }),
    ).toMatchObject({ ok: false, code: 'invalid-target' })

    // 3. Real clone expanding ~/Projects
    const cloned = await cloneWorkspaceRepo({
      originUrl: bare.originUrl,
      targetDir: '~/Projects',
      userHomeDir: fakeHome,
    })
    expect(cloned).toEqual({
      ok: true,
      path: path.join(fakeHome, 'Projects', 'cordisx-demo'),
      alreadyExisted: false,
    })
    const readme = await readFile(path.join(fakeHome, 'Projects', 'cordisx-demo', 'README.md'), 'utf8')
    expect(readme).toContain('# sample')

    // 4. Idempotent second clone returns alreadyExisted: true
    const idempotent = await cloneWorkspaceRepo({
      originUrl: bare.originUrl,
      targetDir: '~/Projects',
      userHomeDir: fakeHome,
    })
    expect(idempotent).toEqual({
      ok: true,
      path: path.join(fakeHome, 'Projects', 'cordisx-demo'),
      alreadyExisted: true,
    })

    // 5. Conflict: non-empty non-git directory at destination
    const conflictDir = path.join(fakeHome, 'Projects', 'occupied-dir')
    await mkdir(conflictDir, { recursive: true })
    await writeFile(path.join(conflictDir, 'notes.txt'), 'keep me')
    const conflictRes = await cloneWorkspaceRepo({
      originUrl: bare.originUrl,
      targetDir: '~/Projects',
      repoName: 'occupied-dir',
      userHomeDir: fakeHome,
    })
    expect(conflictRes).toMatchObject({ ok: false, code: 'target-exists' })

    // 6. Conflict: existing git repo pointing at a DIFFERENT origin
    const otherRepoDir = path.join(fakeHome, 'Projects', 'other-origin')
    await createSampleGitRepo({
      dir: otherRepoDir,
      originUrl: 'https://github.com/other/repo.git',
    })
    const otherOriginRes = await cloneWorkspaceRepo({
      originUrl: bare.originUrl,
      targetDir: '~/Projects',
      repoName: 'other-origin',
      userHomeDir: fakeHome,
    })
    expect(otherOriginRes).toMatchObject({ ok: false, code: 'target-exists' })
  })

  it('serves POST /mesh/v1/workspaces/git-meta over Mutual Ed25519, denies guests, and degrades gracefully on 404/501/offline peers', async () => {
    const repoRoot = await makeTempDir('cx-mesh-repo-')
    const remoteRepo = await createSampleGitRepo({
      dir: path.join(repoRoot, 'remote-app'),
      originUrl: 'https://github.com/cordisx/remote-app.git',
      branch: 'main',
    })
    const remoteNonGit = path.join(repoRoot, 'plain')
    await mkdir(remoteNonGit, { recursive: true })

    const localNode = await startWorkspaceMeshNode({ displayName: 'Local Mac' })
    const peerNode = await startWorkspaceMeshNode({ displayName: 'Remote Linux' })
    const legacy404Node = await startWorkspaceMeshNode({ displayName: 'Legacy 404', legacyStatus: 404 })
    const legacy501Node = await startWorkspaceMeshNode({ displayName: 'Legacy 501', legacyStatus: 501 })

    for (const remote of [peerNode, legacy404Node, legacy501Node]) {
      const invite = await localNode.service.createInvite({ ttlMs: 60_000 })
      await remote.service.joinWithInviteToken({ token: invite.token, selfEndpointOverride: remote.origin })
    }

    // 1. Valid peer query resolves remote git metadata
    const res = await localNode.service.queryPeerWorkspaceGitMeta({
      nodeId: peerNode.nodeId,
      paths: [remoteRepo, remoteNonGit],
      principal: LOCAL_OWNER_PRINCIPAL,
    })
    expect(res.ok).toBe(true)
    expect(res.items).toHaveLength(2)
    expect(res.items[0]).toMatchObject({
      cwd: remoteRepo,
      isGitRepo: true,
      repoRoot: remoteRepo,
      originUrl: 'https://github.com/cordisx/remote-app.git',
      gitOriginKey: 'github.com/cordisx/remote-app',
      branch: 'main',
      exists: true,
    })
    expect(res.items[1]).toEqual({
      cwd: remoteNonGit,
      isGitRepo: false,
      exists: true,
    })

    // 2. Guest principal directly calling peer route receives 403
    const auth = localNode.service.getAuth()!
    const peerEntry = localNode.service.getPeerRegistry().getPeerSync(peerNode.nodeId)!
    const guestAssertion = auth.signPrincipalAssertion(GUEST_PRINCIPAL)
    const guestWireRes = await localNode.service.httpClient.requestPeerJson({
      peer: peerEntry.descriptor,
      method: 'POST',
      pathAndQuery: '/mesh/v1/workspaces/git-meta',
      body: { schemaVersion: 'mesh/v1', paths: [remoteRepo], assertion: guestAssertion },
      principalAssertion: guestAssertion,
    })
    expect(guestWireRes.ok).toBe(false)
    expect(guestWireRes.status).toBe(403)

    // 3. Older peers returning 404 or 501, and unknown peers, gracefully degrade to { ok: true, items: [] }
    expect(
      await localNode.service.queryPeerWorkspaceGitMeta({
        nodeId: legacy404Node.nodeId,
        paths: [remoteRepo],
        principal: LOCAL_OWNER_PRINCIPAL,
      }),
    ).toEqual({ ok: true, items: [] })
    expect(
      await localNode.service.queryPeerWorkspaceGitMeta({
        nodeId: legacy501Node.nodeId,
        paths: [remoteRepo],
        principal: LOCAL_OWNER_PRINCIPAL,
      }),
    ).toEqual({ ok: true, items: [] })
    expect(
      await localNode.service.queryPeerWorkspaceGitMeta({
        nodeId: 'mesh-node-does-not-exist',
        paths: [remoteRepo],
        principal: LOCAL_OWNER_PRINCIPAL,
      }),
    ).toEqual({ ok: true, items: [] })
  })

  it('enforces owner-only /api/renderer/workspace/git-clone (guest & member 403), layered defaultCloneDir, and window bridges', async () => {
    // 1. Auth principal guest blocklist
    expect(isGuestBlockedApiPath(WORKSPACE_GIT_CLONE_ENDPOINT)).toBe(true)
    expect(isGuestBlockedApiPath(`${WORKSPACE_GIT_CLONE_ENDPOINT}/extra`)).toBe(true)
    expect(isGuestBlockedApiPath(WORKSPACE_GIT_META_ENDPOINT)).toBe(true)

    const homeDir = await makeTempDir('cx-web-home-')
    const userHomeDir = await makeTempDir('cx-user-home-')
    const bare = await startLocalBareRepoHttpServer('layered-repo')
    const localRepo = await createSampleGitRepo({
      dir: path.join(userHomeDir, 'existing-repo'),
      originUrl: 'git@github.com:cordisx/existing.git',
      branch: 'main',
    })

    // Layered config engine returning custom defaultCloneDir for local-owner
    const engine = new LayeredConfigEngine({
      namespaces: [CONVERSATIONS_UI_CONFIG_NAMESPACE],
      userProvider: {
        layer: 'user',
        read: ctx =>
          ctx.namespace === CONVERSATIONS_UI_CONFIG_NAMESPACE.namespace && ctx.accountId === 'local-owner'
            ? { values: { defaultCloneDir: '~/CustomClones' } }
            : undefined,
      },
    })
    const owner = makeFakeOwner(homeDir)

    const callAttachmentRoute = async (pathname: string, body: unknown, principal: ManagerPrincipal) => {
      const mock = makeMockResponse()
      const handled = await handleManagerWebAttachmentHttp({
        request: makeMockJsonRequest(pathname, body),
        response: mock.response,
        url: new URL(`http://127.0.0.1:4193${pathname}`),
        owner,
        homeDir,
        userHomeDir,
        session: {
          controller: new AbortController(),
          rendererOpen: Promise.resolve({ handle: 'ok' } as never),
          principal,
        },
        layeredConfigEngine: engine,
        activeSession: () => true,
        revoked: () => undefined,
      })
      expect(handled).toBe(true)
      return { status: mock.status(), body: mock.body() }
    }

    // 2. Guest blocked on git-meta and git-clone
    const guestMeta = await callAttachmentRoute(WORKSPACE_GIT_META_ENDPOINT, { paths: [localRepo] }, GUEST_PRINCIPAL)
    expect(guestMeta.status).toBe(403)
    expect(guestMeta.body).toMatchObject({ ok: false, code: 'forbidden' })

    const guestClone = await callAttachmentRoute(
      WORKSPACE_GIT_CLONE_ENDPOINT,
      { originUrl: bare.originUrl },
      GUEST_PRINCIPAL,
    )
    expect(guestClone.status).toBe(403)
    expect(guestClone.body).toMatchObject({ ok: false, code: 'forbidden' })

    // 3. Non-owner member blocked on git-clone (owner-only!)
    const memberClone = await callAttachmentRoute(
      WORKSPACE_GIT_CLONE_ENDPOINT,
      { originUrl: bare.originUrl },
      MEMBER_PRINCIPAL,
    )
    expect(memberClone.status).toBe(403)
    expect(memberClone.body).toMatchObject({ ok: false, code: 'forbidden' })

    // 4. Owner git-meta works locally
    const ownerMeta = await callAttachmentRoute(
      WORKSPACE_GIT_META_ENDPOINT,
      { paths: [localRepo] },
      LOCAL_OWNER_PRINCIPAL,
    )
    expect(ownerMeta.status).toBe(200)
    expect(ownerMeta.body).toMatchObject({
      ok: true,
      items: [{ cwd: localRepo, isGitRepo: true, gitOriginKey: 'github.com/cordisx/existing', branch: 'main' }],
    })

    // 5. Owner git-clone without targetDir uses user's layered `conversations.ui.defaultCloneDir` (`~/CustomClones`)
    const ownerClone = await callAttachmentRoute(
      WORKSPACE_GIT_CLONE_ENDPOINT,
      { originUrl: bare.originUrl },
      LOCAL_OWNER_PRINCIPAL,
    )
    expect(ownerClone.status).toBe(200)
    expect(ownerClone.body).toEqual({
      ok: true,
      path: path.join(userHomeDir, 'CustomClones', 'layered-repo'),
      alreadyExisted: false,
    })

    // 6. Window bridges (__cordisxPlatformWorkspaceGitMetaV1 & __cordisxPlatformWorkspaceGitCloneV1)
    const calls: Array<{ readonly url: string; readonly headers: Record<string, string>; readonly body: unknown }> = []
    const fakeWindow = {
      fetch: async (url: string, init?: RequestInit) => {
        calls.push({
          url,
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        })
        if (url === WORKSPACE_GIT_META_ENDPOINT) {
          return new Response(
            JSON.stringify({
              ok: true,
              items: [{ cwd: '/repo', isGitRepo: true, gitOriginKey: 'github.com/a/b', exists: true }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({ ok: true, path: '/home/u/Projects/b', alreadyExisted: false }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    } as unknown as Window & Record<string, unknown>

    const dispose = installIndependentAttachmentBindings({
      window: fakeWindow,
      sessionToken: 'a'.repeat(64),
      isClosed: () => false,
      onUnauthorized: () => undefined,
    })

    const metaBridge = fakeWindow.__cordisxPlatformWorkspaceGitMetaV1 as (
      input: CordisXWorkspaceGitMetaRequest,
    ) => Promise<CordisXWorkspaceGitMetaResult>
    const cloneBridge = fakeWindow.__cordisxPlatformWorkspaceGitCloneV1 as (
      input: CordisXWorkspaceGitCloneRequest,
    ) => Promise<CordisXWorkspaceGitCloneResult>
    expect(typeof metaBridge).toBe('function')
    expect(typeof cloneBridge).toBe('function')

    // Empty paths short-circuits cleanly
    expect(await metaBridge({ paths: [] })).toEqual({ ok: true, items: [] })
    expect(calls).toHaveLength(0)

    const metaRes = await metaBridge({ paths: ['/repo'], nodeId: 'peer-1' })
    expect(metaRes).toEqual({
      ok: true,
      items: [{ cwd: '/repo', isGitRepo: true, gitOriginKey: 'github.com/a/b', exists: true }],
    })
    const cloneRes = await cloneBridge({ originUrl: 'https://github.com/a/b.git', targetDir: '~/Code' })
    expect(cloneRes).toEqual({ ok: true, path: '/home/u/Projects/b', alreadyExisted: false })

    expect(calls).toHaveLength(2)
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${'a'.repeat(64)}`)
    expect(calls[0]?.body).toEqual({ paths: ['/repo'], nodeId: 'peer-1' })
    expect(calls[1]?.body).toEqual({ originUrl: 'https://github.com/a/b.git', targetDir: '~/Code' })

    dispose()
    expect(fakeWindow.__cordisxPlatformWorkspaceGitMetaV1).toBeUndefined()
    expect(fakeWindow.__cordisxPlatformWorkspaceGitCloneV1).toBeUndefined()
  })

  it('validates conversations.ui.defaultCloneDir in layered config and unifies WorkspaceColumns middle sidebar background', async () => {
    const base = resolveLayeredConfig({ spec: CONVERSATIONS_UI_CONFIG_NAMESPACE })
    expect(base.effective.defaultCloneDir).toBe('~/Projects')
    expect(base.scopes.defaultCloneDir).toBe('user-overridable')

    const validMutation = validateUserLayerMutation({
      spec: CONVERSATIONS_UI_CONFIG_NAMESPACE,
      currentResolution: base,
      values: { defaultCloneDir: '  ~/Work/repos  ' },
    })
    expect(validMutation.ok).toBe(true)
    if (validMutation.ok) {
      expect(validMutation.normalized.defaultCloneDir).toBe('~/Work/repos')
    }

    for (const badValue of ['', '   ', 'x'.repeat(513), '~/bad\ndir', '~/bad\rdir', '~/bad\u0000dir', 42]) {
      const badMutation = validateUserLayerMutation({
        spec: CONVERSATIONS_UI_CONFIG_NAMESPACE,
        currentResolution: base,
        values: { defaultCloneDir: badValue },
      })
      expect(badMutation.ok).toBe(false)
    }

    // Sidebar color unification contract check
    const reactRuntime = await readFile(
      new URL('../packages/cli/src/renderer/react-runtime.ts', import.meta.url),
      'utf8',
    )
    const standaloneCss = await readFile(
      new URL('../packages/cli/src/renderer/manager/manager-standalone.css', import.meta.url),
      'utf8',
    )
    expect(reactRuntime).toContain('.cxr-ui-workspace-columns__middle{background:var(--cx-surface-raised)}')
    expect(standaloneCss).toMatch(
      /workspace-columns\/v1[^\n]*\n\s*>\s*:first-child:not\(\.cxr-content\)\s*\{[^}]*background:\s*var\(--cx-surface-raised\);/u,
    )
  })
})
