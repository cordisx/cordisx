import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import {
  executeServiceTaskRequest,
  parseServiceTaskRequest,
} from '../packages/cli/src/cli/service-renderer-task-operations.js'
import { installIndependentHostBindings } from '../packages/cli/src/independent-manager/host-bindings.js'
import {
  AttachmentStagingError,
  pruneStagedAttachments,
  removeStagedAttachment,
  stageAttachmentBuffer,
  verifyStagedAttachments,
} from '../packages/cli/src/launcher/attachment-staging.js'
import {
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_TURN_FILES,
  type CordisXFileReference,
  type CordisXStagedAttachment,
  validFileReferences,
  validStagedAttachments,
} from '../packages/cli/src/platform-attachments.js'
import { acpStagedInputs } from '../packages/cli/src/providers/acp-turn-files.js'
import { LocalCodexProviderAdapter } from '../packages/cli/src/providers/local-codex-adapter.js'
import { prepareStagedTurnInput } from '../packages/cli/src/providers/local-turn-files.js'
import { defaultNoWorkspaceCwd } from '../packages/cli/src/renderer/platform/platform-runtime-exact-scope.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

// Valid 1x1 PNG bytes (magic header + minimal payload)
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00])
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n')

describe('attachment staging on disk', () => {
  it('stages arbitrary file types (PDF, WebP, GIF, code, multi-MB binary) with 0600 perms and sha256', async () => {
    const homeDir = await makeTempDir('cx-attach-home-')
    const profileId = 'default'
    const bigBinary = new Uint8Array(4 * 1024 * 1024)
    bigBinary.fill(0x5a)

    const pdf = await stageAttachmentBuffer({
      homeDir,
      profileId,
      name: 'Quarterly Report (2026).pdf',
      mediaType: 'application/pdf',
      bytes: PDF_BYTES,
      skipPrune: true,
    })
    const webp = await stageAttachmentBuffer({
      homeDir,
      profileId,
      name: 'diagram.webp',
      bytes: WEBP_BYTES,
      skipPrune: true,
    })
    const archive = await stageAttachmentBuffer({
      homeDir,
      profileId,
      name: 'dump.bin',
      bytes: bigBinary,
      skipPrune: true,
    })

    expect(pdf.mediaType).toBe('application/pdf')
    expect(pdf.isImage).toBe(false)
    expect(pdf.size).toBe(PDF_BYTES.byteLength)
    expect(pdf.sha256).toBe(createHash('sha256').update(PDF_BYTES).digest('hex'))
    expect(pdf.path).toContain(path.join('attachments', profileId, pdf.id))

    expect(webp.mediaType).toBe('image/webp')
    expect(webp.isImage).toBe(true)

    expect(archive.size).toBe(4 * 1024 * 1024)
    expect(archive.mediaType).toBe('application/octet-stream')
    expect(archive.isImage).toBe(false)

    if (process.platform !== 'win32') {
      const fileStat = await stat(pdf.path)
      expect(fileStat.mode & 0o777).toBe(0o600)
      const dirStat = await stat(path.dirname(pdf.path))
      expect(dirStat.mode & 0o777).toBe(0o700)
    }

    const removed = await removeStagedAttachment({ homeDir, profileId, id: archive.id })
    expect(removed).toBe(true)
    expect(await removeStagedAttachment({ homeDir, profileId, id: archive.id })).toBe(false)
  })

  it('supports up to 10 files per turn and rejects >25 MiB per file or >10 files', async () => {
    const homeDir = await makeTempDir('cx-attach-limits-')
    const profileId = 'work'
    const staged: CordisXStagedAttachment[] = []
    for (let i = 0; i < ATTACHMENT_MAX_TURN_FILES; i += 1) {
      staged.push(
        await stageAttachmentBuffer({
          homeDir,
          profileId,
          name: `log-${i}.log`,
          bytes: new TextEncoder().encode(`line ${i}\n`),
          skipPrune: true,
        }),
      )
    }
    expect(validStagedAttachments(staged)).toBe(true)
    const verified = await verifyStagedAttachments({ attachments: staged, homeDir, profileId })
    expect(verified).toHaveLength(10)

    const eleventh = await stageAttachmentBuffer({
      homeDir,
      profileId,
      name: 'log-10.log',
      bytes: new TextEncoder().encode('extra\n'),
      skipPrune: true,
    })
    expect(validStagedAttachments([...staged, eleventh])).toBe(false)
    await expect(
      verifyStagedAttachments({ attachments: [...staged, eleventh], homeDir, profileId }),
    ).rejects.toThrow(AttachmentStagingError)

    await expect(
      stageAttachmentBuffer({
        homeDir,
        profileId,
        name: 'too-big.bin',
        bytes: new Uint8Array(1024),
        maxBytes: 512,
        skipPrune: true,
      }),
    ).rejects.toMatchObject({ code: 'file-too-large' })
  })

  it('prunes stale and excess staged attachments cleanly', async () => {
    const homeDir = await makeTempDir('cx-attach-prune-')
    const profileId = 'default'
    const oldFile = await stageAttachmentBuffer({
      homeDir,
      profileId,
      name: 'old.txt',
      bytes: new TextEncoder().encode('old'),
      skipPrune: true,
    })
    const fresh1 = await stageAttachmentBuffer({
      homeDir,
      profileId,
      name: 'fresh1.txt',
      bytes: new TextEncoder().encode('1'),
      skipPrune: true,
    })
    const fresh2 = await stageAttachmentBuffer({
      homeDir,
      profileId,
      name: 'fresh2.txt',
      bytes: new TextEncoder().encode('2'),
      skipPrune: true,
    })
    const longAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
    await utimes(oldFile.path, longAgo, longAgo)
    const olderFresh = new Date(Date.now() - 60_000)
    await utimes(fresh1.path, olderFresh, olderFresh)

    const pruned = await pruneStagedAttachments(homeDir, profileId, { maxFiles: 1 })
    expect(pruned).toBe(2)
    await expect(stat(fresh2.path)).resolves.toBeTruthy()
    await expect(stat(oldFile.path)).rejects.toThrow()
  })

  it('rejects path traversal, symlinks escaping staging dir, cross-profile files, and null bytes', async () => {
    const homeDir = await makeTempDir('cx-attach-sec-')
    const outsideFile = path.join(homeDir, 'secret.txt')
    await writeFile(outsideFile, 'top-secret')

    const legitimate = await stageAttachmentBuffer({
      homeDir,
      profileId: 'profile-a',
      name: 'ok.txt',
      bytes: new TextEncoder().encode('hello'),
      skipPrune: true,
    })

    // Cross-profile attempt rejected
    await expect(
      verifyStagedAttachments({ attachments: [legitimate], homeDir, profileId: 'profile-b' }),
    ).rejects.toMatchObject({ code: 'invalid-path' })

    // Symlink inside staging dir pointing outside rejected
    const symlinkId = '00000000-0000-4000-8000-000000000001-escape.txt'
    const symlinkPath = path.join(path.dirname(legitimate.path), symlinkId)
    await symlink(outsideFile, symlinkPath)
    const symlinkAttachment: CordisXStagedAttachment = {
      ...legitimate,
      id: symlinkId,
      name: 'escape.txt',
      path: symlinkPath,
    }
    await expect(
      verifyStagedAttachments({ attachments: [symlinkAttachment], homeDir, profileId: 'profile-a' }),
    ).rejects.toMatchObject({ code: 'invalid-path' })

    // Literal traversal in path rejected
    const traversalAttachment: CordisXStagedAttachment = {
      ...legitimate,
      path: `${path.dirname(legitimate.path)}/../secret.txt`,
    }
    await expect(
      verifyStagedAttachments({ attachments: [traversalAttachment], homeDir, profileId: 'profile-a' }),
    ).rejects.toMatchObject({ code: 'invalid-path' })

    // Outside existing file rejected
    const outsideAttachment: CordisXStagedAttachment = {
      ...legitimate,
      id: 'secret.txt',
      name: 'secret.txt',
      path: outsideFile,
    }
    await expect(
      verifyStagedAttachments({ attachments: [outsideAttachment], homeDir, profileId: 'profile-a' }),
    ).rejects.toMatchObject({ code: 'invalid-path' })

    // Traversal in remove id rejected
    await expect(
      removeStagedAttachment({ homeDir, profileId: 'profile-a', id: '../secret.txt' }),
    ).rejects.toMatchObject({ code: 'invalid-path' })

    // Null bytes and '..' in workspace file references rejected
    expect(
      validFileReferences([
        { path: '/tmp/foo\u0000bar.ts', relativePath: 'foo.ts', name: 'foo.ts', kind: 'file' },
      ]),
    ).toBe(false)
    expect(
      validFileReferences([
        { path: '/tmp/a/b.ts', relativePath: '../b.ts', name: 'b.ts', kind: 'file' },
      ]),
    ).toBe(false)
  })
})

describe('Codex localImage & ACP path-based runtime projection', () => {
  it('projects staged images as native Codex localImage (zero base64!) and non-image/workspace refs as structured paths', async () => {
    const homeDir = await makeTempDir('cx-codex-proj-')
    const png = await stageAttachmentBuffer({
      homeDir,
      profileId: 'default',
      name: 'screenshot.png',
      bytes: PNG_BYTES,
      skipPrune: true,
    })
    const gif = await stageAttachmentBuffer({
      homeDir,
      profileId: 'default',
      name: 'demo.gif',
      bytes: GIF_BYTES,
      skipPrune: true,
    })
    const pdf = await stageAttachmentBuffer({
      homeDir,
      profileId: 'default',
      name: 'spec.pdf',
      bytes: PDF_BYTES,
      skipPrune: true,
    })
    const refs: readonly CordisXFileReference[] = [
      { path: '/repo/src/index.ts', relativePath: 'src/index.ts', name: 'index.ts', kind: 'file', size: 120 },
      { path: '/repo/packages/cli', relativePath: 'packages/cli', name: 'cli', kind: 'directory' },
    ]

    const prepared = await prepareStagedTurnInput({
      message: 'Please inspect these artifacts',
      stagedAttachments: [png, gif, pdf],
      fileReferences: refs,
      stagingDir: path.dirname(png.path),
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return

    const serialized = JSON.stringify(prepared.value.input)
    expect(serialized).not.toContain('base64')
    expect(serialized).not.toContain('data:image/')
    expect(prepared.value.input).toEqual([
      {
        type: 'text',
        text: [
          'Please inspect these artifacts',
          [
            `[Attached file: spec.pdf (${PDF_BYTES.byteLength} B) at ${pdf.path}]`,
            '[Referenced file: /repo/src/index.ts]',
            '[Referenced folder: /repo/packages/cli]',
          ].join('\n'),
        ].join('\n\n'),
        text_elements: [],
      },
      { type: 'localImage', path: png.path },
      { type: 'localImage', path: gif.path },
    ])

    // Verify LocalCodexProviderAdapter sends localImage on turn/start and turn/steer
    const calls: { method: string; params: unknown }[] = []
    const rpc = {
      generation: 'gen-1',
      request: vi.fn(async (method: string, params: unknown) => {
        calls.push({ method, params })
        if (method === 'turn/start') return { turn: { id: 'turn-1' } }
        if (method === 'turn/steer') return { turnId: 'turn-1' }
        throw new Error(`unexpected ${method}`)
      }),
      close: vi.fn(async () => undefined),
    }
    const adapter = new LocalCodexProviderAdapter(
      {
        id: 'codex-local',
        kind: 'local-codex',
        displayName: 'Codex',
        sourceProviderId: 'openai',
        codexExecutable: 'codex',
        codexHome: homeDir,
        enabled: true,
        timeoutMs: 5_000,
      },
      rpc as never,
    )

    const started = await adapter.submitTurn({
      session: { providerId: 'codex-local', remoteSessionId: 'thread-1' },
      message: '',
      stagedAttachments: [png],
      fileReferences: refs,
    })
    expect(started.ok).toBe(true)
    const startCall = calls.find(c => c.method === 'turn/start')
    expect(JSON.stringify(startCall?.params)).toContain('"type":"localImage"')
    expect(JSON.stringify(startCall?.params)).not.toContain('base64')

    const steered = await adapter.controlTurn({
      action: 'steer',
      session: { providerId: 'codex-local', remoteSessionId: 'thread-1' },
      turnId: 'turn-1',
      message: 'Also check this',
      stagedAttachments: [png],
    })
    expect(steered.ok).toBe(true)
    const steerCall = calls.find(c => c.method === 'turn/steer')
    expect(JSON.stringify(steerCall?.params)).toContain('"type":"localImage"')

    // Verify ACP (Claude/AGY/Aiden) projection includes exact local file paths for images & files
    const acp = await acpStagedInputs({
      message: 'Review',
      stagedAttachments: [png, pdf],
      fileReferences: refs,
      stagingDir: path.dirname(png.path),
    })
    expect(acp.ok).toBe(true)
    if (!acp.ok) return
    expect(acp.prompt).toContain(`[Attached image: screenshot.png (${PNG_BYTES.byteLength} B) at ${png.path}]`)
    expect(acp.prompt).toContain(`[Attached file: spec.pdf (${PDF_BYTES.byteLength} B) at ${pdf.path}]`)
    expect(acp.prompt).toContain('[Referenced file: /repo/src/index.ts]')
    expect(acp.prompt).toContain('[Referenced folder: /repo/packages/cli]')
  })
})

describe('service task operations: staged attachments + no-workspace tasks.create', () => {
  it('allows omitted or empty cwd on tasks.create (no-workspace mode) while rejecting relative cwd', async () => {
    const omitted = parseServiceTaskRequest('create', {
      model: { providerId: 'codex-local', modelId: 'gpt-5' },
      initialMessage: 'Hello without workspace',
    })
    const empty = parseServiceTaskRequest('create', {
      model: { providerId: 'codex-local', modelId: 'gpt-5' },
      cwd: '',
    })
    const expectedCwd = defaultNoWorkspaceCwd(process.platform === 'win32' ? 'win32' : 'posix')
    expect(omitted.kind).toBe('create')
    if (omitted.kind === 'create') expect(omitted.input.cwd).toBe(expectedCwd)
    expect(empty.kind).toBe('create')
    if (empty.kind === 'create') expect(empty.input.cwd).toBe(expectedCwd)

    expect(() =>
      parseServiceTaskRequest('create', {
        model: { providerId: 'codex-local', modelId: 'gpt-5' },
        cwd: 'relative/path',
      })
    ).toThrow()

    const createdCalls: unknown[] = []
    const submitCalls: unknown[] = []
    const homeDir = await makeTempDir('cx-task-op-')
    const staged = await stageAttachmentBuffer({
      homeDir,
      profileId: 'default',
      name: 'note.md',
      bytes: new TextEncoder().encode('# hi'),
      skipPrune: true,
    })
    const req = parseServiceTaskRequest('create', {
      model: { providerId: 'codex-local', modelId: 'gpt-5' },
      cwd: '',
      initialMessage: '',
      stagedAttachments: [staged],
      fileReferences: [{ path: '/tmp/a.ts', relativePath: 'a.ts', name: 'a.ts', kind: 'file' }],
    })
    const outcome = await executeServiceTaskRequest({
      request: req,
      scope: { providers: ['codex-local'], cwdRoots: [expectedCwd] },
      attachmentScope: { homeDir, profileId: 'default' },
      current: () => true,
      markEffect: () => undefined,
      platform: {
        listModels: async () => ({
          ok: true,
          value: {
            contract: 'cordisx.platform-model-page/v1',
            schemaVersion: 1,
            providerIds: ['codex-local'],
            models: [{
              contract: 'cordisx.platform-model/v1',
              schemaVersion: 1,
              ref: { providerId: 'codex-local', modelId: 'gpt-5' },
              hostId: 'codex-local',
              label: 'GPT-5',
            }],
          },
        }),
        listTasks: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'unused' } }),
        readTask: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'unused' } }),
        createTask: async input => {
          createdCalls.push(input)
          return {
            ok: true,
            value: {
              contract: 'cordisx.platform-session/v1',
              schemaVersion: 1,
              ref: { providerId: 'codex-local', remoteSessionId: 's-1' },
              hostId: 'codex-local',
              model: input.model,
              cwd: input.cwd,
              state: 'active',
            },
          }
        },
        controlTask: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'unused' } }),
        submitTurn: async input => {
          submitCalls.push(input)
          return { ok: true, value: { session: input.session, turnId: 't-1' } }
        },
        controlTurn: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'unused' } }),
      },
    })
    expect(outcome).toMatchObject({ ok: true, value: { status: 'created' } })
    expect(createdCalls).toHaveLength(1)
    expect(submitCalls).toHaveLength(1)
    expect(submitCalls[0]).toMatchObject({
      message: '',
      stagedAttachments: [{ id: staged.id, path: staged.path }],
    })
  })
})

describe('Web Manager HTTP endpoints & Host bindings', () => {
  it('authenticates POST /api/renderer/attachments/upload, /remove, and /workspace/entries', async () => {
    const homeDir = await makeTempDir('cx-web-home-')
    const workspaceDir = await makeTempDir('cx-web-ws-')
    await mkdir(path.join(workspaceDir, 'src'), { recursive: true })
    await writeFile(path.join(workspaceDir, 'src', 'hello.ts'), 'export const x = 1\n')

    const owner: ManagerOwner = {
      appId: 'codex',
      profileId: 'default',
      homeDir,
      generation: 'gen-1',
      pid: process.pid,
      processStartedAt: 'now',
      isCurrent: async () => true,
      request: async op => {
        if (
          (op as { kind?: string; action?: string }).kind === 'manager-renderer'
          && (op as { action?: string }).action === 'open'
        ) {
          return {
            status: 'ok',
            channels: ['plugin-management', 'platform-tasks'],
            commands: false,
            handle: {
              rendererId: 'a'.repeat(64),
              grant: 'b'.repeat(64),
              ownerGeneration: 'gen-1',
            },
          }
        }
        return { status: 'ok' }
      },
    }

    const web = await startManagerWeb(owner, {
      homeDir,
      rendererGateway: {
        pid: process.pid,
        processStartedAt: 'now',
        instanceToken: 'c'.repeat(64),
      },
    })

    try {
      const origin = web.origin
      // 1. Unauthenticated rejected
      const unauth = await fetch(`${origin}/api/renderer/attachments/upload`, {
        method: 'POST',
        headers: { origin },
        body: PNG_BYTES,
      })
      expect(unauth.status).toBe(401)

      // 2. Create session & open renderer
      const bootstrapToken = new URL(web.url).hash.slice(1)
      const sessRes = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ token: bootstrapToken }),
      })
      expect(sessRes.status).toBe(200)
      const { token } = await sessRes.json() as { token: string }

      // Before /api/renderer/open, upload must be rejected (503)
      const preOpen = await fetch(`${origin}/api/renderer/attachments/upload`, {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
        body: PNG_BYTES,
      })
      expect(preOpen.status).toBe(503)

      const openRes = await fetch(`${origin}/api/renderer/open`, {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      expect(openRes.status).toBe(200)

      // 3. Raw binary upload succeeds
      const uploadRes = await fetch(`${origin}/api/renderer/attachments/upload`, {
        method: 'POST',
        headers: {
          origin,
          authorization: `Bearer ${token}`,
          'content-type': 'application/octet-stream',
          'x-cordisx-attachment-name': encodeURIComponent('photo test.png'),
          'x-cordisx-attachment-media-type': 'image/png',
        },
        body: PNG_BYTES,
      })
      expect(uploadRes.status).toBe(200)
      const uploaded = await uploadRes.json() as { ok: true; attachment: CordisXStagedAttachment }
      expect(uploaded.ok).toBe(true)
      expect(uploaded.attachment.name).toBe('photo test.png')
      expect(uploaded.attachment.isImage).toBe(true)
      expect(uploaded.attachment.size).toBe(PNG_BYTES.byteLength)

      // 4. Multipart upload succeeds
      const form = new FormData()
      form.append('file', new Blob([PDF_BYTES], { type: 'application/pdf' }), 'guide.pdf')
      const mpRes = await fetch(`${origin}/api/renderer/attachments/upload`, {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${token}` },
        body: form,
      })
      expect(mpRes.status).toBe(200)
      const mpJson = await mpRes.json() as { ok: true; attachment: CordisXStagedAttachment }
      expect(mpJson.ok).toBe(true)
      expect(mpJson.attachment.name).toBe('guide.pdf')
      expect(mpJson.attachment.mediaType).toBe('application/pdf')
      expect(mpJson.attachment.isImage).toBe(false)

      // 5. Remove staged file
      const rmRes = await fetch(`${origin}/api/renderer/attachments/remove`, {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ id: uploaded.attachment.id }),
      })
      expect(rmRes.status).toBe(200)
      expect(await rmRes.json()).toEqual({ ok: true, removed: true })

      // 6. Workspace entries search
      const wsRes = await fetch(`${origin}/api/renderer/workspace/entries`, {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ cwd: workspaceDir, query: 'hello', limit: 10 }),
      })
      expect(wsRes.status).toBe(200)
      const wsJson = await wsRes.json() as { ok: true; entries: CordisXFileReference[] }
      expect(wsJson.ok).toBe(true)
      expect(wsJson.entries[0]?.relativePath).toBe('src/hello.ts')

      // 7. Host bindings wire Bearer token privately and clean up on dispose
      const fakeWindow = {
        fetch: (input: string | URL, init?: RequestInit) =>
          fetch(new URL(String(input), origin), {
            ...init,
            headers: { ...(init?.headers as Record<string, string>), origin },
          }),
      } as unknown as Window & Record<string, unknown>
      const dispose = installIndependentHostBindings({
        window: fakeWindow,
        sessionToken: token,
        channels: ['platform-tasks'],
      })
      const uploadFn = fakeWindow.__cordisxPlatformAttachmentUploadV1 as (input: unknown) => Promise<{ ok: boolean }>
      const searchFn = fakeWindow.__cordisxPlatformWorkspaceSearchV1 as (
        input: unknown,
      ) => Promise<{ ok: boolean; entries?: CordisXFileReference[] }>
      expect(typeof uploadFn).toBe('function')
      expect(typeof searchFn).toBe('function')
      const boundUpload = await uploadFn({ file: WEBP_BYTES, name: 'bound.webp', mediaType: 'image/webp' })
      expect(boundUpload.ok).toBe(true)
      const boundSearch = await searchFn({ cwd: workspaceDir, query: 'src' })
      expect(boundSearch.ok).toBe(true)
      expect(boundSearch.entries?.some(e => e.kind === 'directory' && e.relativePath === 'src')).toBe(true)
      dispose()
      expect(fakeWindow.__cordisxPlatformAttachmentUploadV1).toBeUndefined()
      expect(fakeWindow.__cordisxPlatformWorkspaceSearchV1).toBeUndefined()
      expect(ATTACHMENT_MAX_FILE_BYTES).toBe(25 * 1024 * 1024)
    } finally {
      await web.close()
    }
  })
})
