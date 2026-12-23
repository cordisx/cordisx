import { Readable } from 'node:stream'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ATTACHMENT_PREVIEW_ENDPOINT,
  handleManagerWebAttachmentHttp,
} from '../packages/cli/src/cli/manager-web-attachments.js'
import {
  extractStagedAttachmentRefFromPath,
  readCodexRolloutInputImage,
  readStagedImageAttachment,
} from '../packages/cli/src/launcher/attachment-preview.js'
import { readCodexRolloutTail } from '../packages/cli/src/local-history/transcript-codex-parser.js'
import { projectItem } from '../packages/cli/src/providers/local-turn-projection.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`
const SESSION_ID = '01a27e3d-b149-7541-a0b1-900ae81ebd30'
const STAGED_ID = 'a826f66a-50ea-403f-90db-5471cdd146e2-image.png'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeMockHttp(body: unknown) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage & {
    method: string
    headers: Record<string, string>
  }
  req.method = 'POST'
  req.headers = { 'content-type': 'application/json' }
  const chunks: Buffer[] = []
  let statusCode = 200
  const headers = new Map<string, string>()
  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers.set(k.toLowerCase(), v)
      }
      return res
    },
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value)
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase())
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    },
  } as unknown as ServerResponse
  return {
    req,
    res,
    result: () => ({
      statusCode,
      headers: Object.fromEntries(headers),
      body: Buffer.concat(chunks),
    }),
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('Codex user image extraction and deduplication', () => {
  it('merges response_item and item_completed UserMessage echoes into one clean user item with staged + rollout refs', async () => {
    const dir = await makeTempDir('cx-codex-img-')
    const stagedPath = `/Users/example/.cordisx/attachments/default/${STAGED_ID}`
    const rolloutPath = path.join(dir, `rollout-2026-12-16T17-45-02-${SESSION_ID}.jsonl`)

    const responseLine = JSON.stringify({
      timestamp: '2026-12-23T07:48:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        internal_chat_message_metadata_passthrough: { turn_id: 'turn-1', content_item_kinds: ['user.text'] },
        content: [
          { type: 'input_text', text: '发我一下你的白名单 deviceid' },
          { type: 'input_text', text: `<image name=[Image #1] path="${stagedPath}">` },
          { type: 'input_image', image_url: TINY_PNG_DATA_URL },
          { type: 'input_text', text: '</image>' },
        ],
      },
    })
    const userMsgLine = JSON.stringify({
      timestamp: '2026-12-23T07:48:00.100Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: 'turn-1',
        item: {
          type: 'UserMessage',
          id: '01a2a1df-b735-7ce1-987b-b3d13483aa47',
          client_id: 'client-123',
          content: [
            { type: 'text', text: '发我一下你的白名单 deviceid' },
            { type: 'local_image', path: stagedPath },
          ],
        },
      },
    })
    const taskStartLine = JSON.stringify({
      timestamp: '2026-12-23T07:48:00.000Z',
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-1' },
    })
    const taskCompleteLine = JSON.stringify({
      timestamp: '2026-12-23T07:48:05.000Z',
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: '722853218224871' },
    })
    const content = [taskStartLine, responseLine, userMsgLine, taskCompleteLine].join('\n') + '\n'
    await writeFile(rolloutPath, content, 'utf8')

    const tail = await readCodexRolloutTail(rolloutPath, { limit: 10 })
    expect(tail.turns).toHaveLength(1)
    const userItems = tail.turns[0]!.items.filter(item => item.kind === 'user-message')
    expect(userItems).toHaveLength(1)
    const userItem = userItems[0]!
    expect(userItem.id).toBe('01a2a1df-b735-7ce1-987b-b3d13483aa47')
    expect(userItem.text).toBe('发我一下你的白名单 deviceid')
    expect(userItem.inputAssociation?.inputId).toBe('client-123')
    expect(userItem.attachmentSummary).toEqual({ images: 1 })
    expect(userItem.imageAttachments).toHaveLength(1)
    expect(userItem.imageAttachments![0]).toEqual({
      id: `staged:default/${STAGED_ID}`,
      stagedId: STAGED_ID,
      stagedProfileId: 'default',
      alt: 'image.png',
      rolloutImage: {
        sessionId: SESSION_ID,
        lineOffset: Buffer.byteLength(taskStartLine + '\n'),
        imageIndex: 0,
      },
    })
  })

  it('collapses duplicate image-only user messages in the same turn', async () => {
    const dir = await makeTempDir('cx-codex-img-only-')
    const stagedPath = `/Users/example/.cordisx/attachments/default/${STAGED_ID}`
    const rolloutPath = path.join(dir, `rollout-2026-12-16T17-45-02-${SESSION_ID}.jsonl`)
    const lines = [
      JSON.stringify({
        timestamp: '2026-12-23T07:48:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-img' },
      }),
      JSON.stringify({
        timestamp: '2026-12-23T07:48:00.010Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          internal_chat_message_metadata_passthrough: { turn_id: 'turn-img' },
          content: [{ type: 'input_image', image_url: TINY_PNG_DATA_URL }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-23T07:48:00.020Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-img',
          item: {
            type: 'UserMessage',
            id: 'img-msg-1',
            content: [{ type: 'local_image', path: stagedPath }],
          },
        },
      }),
    ]
    await writeFile(rolloutPath, lines.join('\n') + '\n', 'utf8')
    const tail = await readCodexRolloutTail(rolloutPath, { limit: 10 })
    const userItems = tail.turns[0]!.items.filter(item => item.kind === 'user-message')
    expect(userItems).toHaveLength(1)
    expect(userItems[0]!.attachmentSummary).toEqual({ images: 1 })
    expect(userItems[0]!.imageAttachments?.[0]?.stagedId).toBe(STAGED_ID)
    expect(userItems[0]!.imageAttachments?.[0]?.rolloutImage?.imageIndex).toBe(0)
  })

  it('recognizes local_image and input_image in local-turn-projection', () => {
    const projected = projectItem({
      id: 'u1',
      type: 'userMessage',
      content: [
        { type: 'text', text: 'check this' },
        { type: 'local_image', path: `/Users/example/.cordisx/attachments/default/${STAGED_ID}` },
        { type: 'input_image', image_url: TINY_PNG_DATA_URL },
      ],
    }, 0)
    expect(projected.attachmentSummary).toEqual({ images: 2 })
    expect(projected.imageAttachments).toEqual([{
      id: `staged:default/${STAGED_ID}`,
      stagedId: STAGED_ID,
      stagedProfileId: 'default',
      alt: 'image.png',
    }])
  })
})

describe('safe attachment preview loader and HTTP route', () => {
  it('parses only safe staged attachment paths and never exposes host paths', () => {
    expect(extractStagedAttachmentRefFromPath(`/Users/x/.cordisx/attachments/default/${STAGED_ID}`)).toEqual({
      stagedProfileId: 'default',
      stagedId: STAGED_ID,
      alt: 'image.png',
    })
    expect(extractStagedAttachmentRefFromPath('/Users/x/.cordisx/attachments/../etc/passwd')).toBeUndefined()
    expect(extractStagedAttachmentRefFromPath('/Users/x/Desktop/secret.png')).toBeUndefined()
  })

  it('reads staged raster images and rejects symlinks, traversal, and SVG files', async () => {
    const homeDir = await makeTempDir('cx-preview-home-')
    const stagingDir = path.join(homeDir, 'attachments', 'default')
    await mkdir(stagingDir, { recursive: true })
    await writeFile(path.join(stagingDir, STAGED_ID), TINY_PNG)
    await writeFile(path.join(stagingDir, 'fake.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    const outsideFile = path.join(homeDir, 'outside.png')
    await writeFile(outsideFile, TINY_PNG)
    await symlink(outsideFile, path.join(stagingDir, 'link.png'))

    const ok = await readStagedImageAttachment({ homeDirs: [homeDir], profileId: 'default', id: STAGED_ID })
    expect(ok?.mediaType).toBe('image/png')
    expect(ok?.bytes.equals(TINY_PNG)).toBe(true)

    expect(await readStagedImageAttachment({ homeDirs: [homeDir], profileId: 'default', id: 'fake.svg' }))
      .toBeUndefined()
    expect(await readStagedImageAttachment({ homeDirs: [homeDir], profileId: 'default', id: 'link.png' }))
      .toBeUndefined()
    expect(await readStagedImageAttachment({ homeDirs: [homeDir], profileId: '..', id: STAGED_ID })).toBeUndefined()
    expect(await readStagedImageAttachment({ homeDirs: [homeDir], profileId: 'default', id: '../outside.png' }))
      .toBeUndefined()
  })

  it('reads fallback input_image bytes from Codex rollout JSONL lineOffset and rejects traversal', async () => {
    const codexHome = await makeTempDir('cx-codex-home-')
    const sessionDir = path.join(codexHome, 'sessions', '2026', '12', '16')
    await mkdir(sessionDir, { recursive: true })
    const rolloutPath = path.join(sessionDir, `rollout-2026-12-16T17-45-02-${SESSION_ID}.jsonl`)
    const line0 = JSON.stringify({ type: 'session_meta', payload: { id: SESSION_ID } }) + '\n'
    const line1 = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: TINY_PNG_DATA_URL }],
      },
    }) + '\n'
    await writeFile(rolloutPath, line0 + line1, 'utf8')

    const resolved = await readCodexRolloutInputImage({
      codexHome,
      ref: { sessionId: SESSION_ID, lineOffset: Buffer.byteLength(line0), imageIndex: 0 },
    })
    expect(resolved?.mediaType).toBe('image/png')
    expect(resolved?.bytes.equals(TINY_PNG)).toBe(true)

    expect(
      await readCodexRolloutInputImage({
        codexHome,
        ref: { sessionId: '../bad', lineOffset: 0, imageIndex: 0 },
      }),
    ).toBeUndefined()
  })

  it('serves authenticated POST /api/renderer/attachments/preview with staged image and rollout fallback', async () => {
    const previewHome = await makeTempDir('cx-http-preview-')
    const userHome = await makeTempDir('cx-http-user-')
    const stagingDir = path.join(previewHome, 'attachments', 'default')
    await mkdir(stagingDir, { recursive: true })
    await writeFile(path.join(stagingDir, STAGED_ID), TINY_PNG)

    const mock = makeMockHttp({ stagedId: STAGED_ID, stagedProfileId: 'default' })
    const handled = await handleManagerWebAttachmentHttp({
      request: mock.req,
      response: mock.res,
      url: new URL(`http://127.0.0.1:51971${ATTACHMENT_PREVIEW_ENDPOINT}`),
      owner: { profileId: 'default', homeDir: previewHome, isCurrent: async () => true } as never,
      homeDir: previewHome,
      userHomeDir: userHome,
      session: { controller: new AbortController(), rendererOpen: Promise.resolve({} as never) },
      activeSession: () => true,
      revoked: () => {},
    })
    expect(handled).toBe(true)
    const out = mock.result()
    expect(out.statusCode).toBe(200)
    expect(out.headers['content-type']).toBe('image/png')
    expect(out.headers['x-content-type-options']).toBe('nosniff')
    expect(out.body.equals(TINY_PNG)).toBe(true)

    const bad = makeMockHttp({ stagedId: '../evil.png' })
    await handleManagerWebAttachmentHttp({
      request: bad.req,
      response: bad.res,
      url: new URL(`http://127.0.0.1:51971${ATTACHMENT_PREVIEW_ENDPOINT}`),
      owner: { profileId: 'default', homeDir: previewHome, isCurrent: async () => true } as never,
      homeDir: previewHome,
      userHomeDir: userHome,
      session: { controller: new AbortController(), rendererOpen: Promise.resolve({} as never) },
      activeSession: () => true,
      revoked: () => {},
    })
    expect(bad.result().statusCode).toBe(400)
  })
})
