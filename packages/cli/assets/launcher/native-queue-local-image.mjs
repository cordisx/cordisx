import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { compactQueueImageProof } from './native-queue-image-proof.mjs'
import { validNativeQueueTurn } from './native-queue-wire.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const jpeg = Buffer.from([0xff, 0xd8, 0xff])
const riff = Buffer.from('RIFF', 'ascii')
const webp = Buffer.from('WEBP', 'ascii')
const gif87a = Buffer.from('GIF87a', 'ascii')
const gif89a = Buffer.from('GIF89a', 'ascii')
const CLIPBOARD_IMAGE_FORMAT = {
  png: { mime: 'image/png', valid: bytes => bytes.length >= png.length && bytes.subarray(0, png.length).equals(png) },
  jpg: {
    mime: 'image/jpeg',
    valid: bytes => bytes.length >= jpeg.length && bytes.subarray(0, jpeg.length).equals(jpeg),
  },
  jpeg: {
    mime: 'image/jpeg',
    valid: bytes => bytes.length >= jpeg.length && bytes.subarray(0, jpeg.length).equals(jpeg),
  },
  webp: {
    mime: 'image/webp',
    valid: bytes => bytes.length >= 12 && bytes.subarray(0, 4).equals(riff) && bytes.subarray(8, 12).equals(webp),
  },
  gif: {
    mime: 'image/gif',
    valid: bytes => bytes.length >= 6 && (bytes.subarray(0, 6).equals(gif87a) || bytes.subarray(0, 6).equals(gif89a)),
  },
}
const clipboardImageFormat = basename => {
  const match = /^codex-clipboard-[a-fA-F0-9-]{16,64}\.(png|jpe?g|webp|gif)$/iu.exec(basename)
  return match ? CLIPBOARD_IMAGE_FORMAT[match[1].toLowerCase()] : undefined
}

/** Freeze only Desktop-owned clipboard images; a queue request never grants arbitrary filesystem reads. */
export async function prepareCompactQueueImage(message, parsed, readThread) {
  const p = message.params, images = parsed.localImages
  const validPaths = images?.paths.every(file =>
    path.isAbsolute(file) && path.normalize(file) === file
    && clipboardImageFormat(path.basename(file)) !== undefined
  )
  const inherited = p.environments == null || Array.isArray(p.environments) && p.environments.length === 0
  const materializedCwd = !inherited && p.environments?.[0]?.cwd
  const metadata = p.responsesapiClientMetadata
  if (
    !validPaths || !readThread || images.paths.length === 0 || images.paths.length > 32
    || metadata?.workspace_kind != null && metadata.workspace_kind !== 'project'
    || !validNativeQueueTurn(message, p.model, inherited)
    || typeof constants.O_NOFOLLOW !== 'number' || !constants.O_NOFOLLOW || !process.getuid
  ) return undefined
  if (
    inherited
    && [
      p.permissions,
      p.approvalPolicy,
      p.approvalsReviewer,
      p.sandboxPolicy,
      p.config,
      p.cwd,
      p.collaborationMode,
      p.serviceTier,
    ].some(value => value != null)
  ) return undefined
  const currentCwd = async () => {
    const { thread } = await readThread(parsed.threadId)
    if (
      thread?.id !== parsed.threadId || typeof thread.cwd !== 'string' || !thread.cwd
      || thread.status?.type !== 'idle'
    ) throw new Error('Queued image thread changed')
    return thread.cwd
  }
  const cwd = await currentCwd()
  if (!inherited && materializedCwd !== cwd) return undefined
  const proof = compactQueueImageProof(
    cwd,
    p.model,
    p.additionalContext,
    images.header,
    images.paths,
    inherited ? (p.effort ?? null) : null,
  )
  if (!proof) return undefined
  return {
    // A materialized request must match the signed full execution context in
    // reserve. Its path proof alone cannot establish explicit permissions.
    digest: inherited ? sha(proof) : sha(JSON.stringify(['cordisx-queue-materialized-image/v1', proof])),
    freeze: () => freezeImages(images.paths),
    projectCurrent: async () => await currentCwd() === cwd,
  }
}

// Called only after the authenticated Host has matched the row's signed file paths and project.
async function freezeImages(paths) {
  const temp = await realpath(tmpdir())
  const digests = [], input = []
  let total = 0
  for (const file of paths) {
    const basename = path.basename(file)
    const format = clipboardImageFormat(basename)
    if (!format) return undefined
    if (await realpath(path.dirname(file)) !== temp) throw new Error('Queued image directory changed')
    // Open by basename under the verified directory, not the original ancestor chain.
    const handle = await open(
      path.join(temp, basename),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const stat = await handle.stat()
      total += stat.size
      if (
        !stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0
        || stat.size < 3 || total > 18_000_000
      ) return undefined
      const bytes = Buffer.alloc(stat.size)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) return undefined
        offset += bytesRead
      }
      if ((await handle.stat()).size !== bytes.length || !format.valid(bytes)) return undefined
      digests.push([file, sha(bytes)])
      input.push({ type: 'image', url: `data:${format.mime};base64,` + bytes.toString('base64') })
    } finally {
      await handle.close()
    }
  }
  return { digest: sha(JSON.stringify(digests)), input }
}
