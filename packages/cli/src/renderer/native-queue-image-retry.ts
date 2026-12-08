import { compactQueueImageProof } from '../../assets/launcher/native-queue-image-proof.mjs'
import { nativeEnrichedText } from './native-queue-payload.js'

const object = (v: unknown): Record<string, unknown> =>
  v != null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const hex = async (bytes: Uint8Array<ArrayBuffer>) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), value => value.toString(16).padStart(2, '0'))
    .join('')

const CLIPBOARD_IMAGE_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
}

/** Recognize the native compact image retry without discarding an explicit execution choice. */
export async function compactRetryImageDigest(
  text: string,
  context: Record<string, unknown>,
  cwd: unknown,
  options: unknown,
) {
  const o = object(options), mode = object(o.collaborationMode), settings = object(mode.settings)
  const roots = context.workspaceRoots, attachments = context.imageAttachments
  const effort = settings.reasoning_effort == null
    ? null
    : typeof settings.reasoning_effort === 'string' && /^[a-zA-Z0-9_-]{1,64}$/u.test(settings.reasoning_effort)
    ? settings.reasoning_effort
    : undefined
  if (
    o.executionHostId !== 'local' || o.agentMode !== 'custom' || o.permissionProfileId != null
    || o.shouldSendPermissionOverrides !== false || o.usePermissionSelection !== false || o.permissionSelection != null
    || o.serviceTier != null || context.__cordisxServiceTier != null && context.__cordisxServiceTier !== 'default'
    || mode.mode !== 'default' || Object.keys(mode).sort().join(',') !== 'mode,settings'
    || Object.keys(settings).sort().join(',') !== 'developer_instructions,model,reasoning_effort'
    || settings.developer_instructions != null || effort === undefined
    || typeof settings.model !== 'string'
    || typeof cwd !== 'string' || !Array.isArray(roots) || roots.length !== 1 || roots[0] !== cwd
    || !Array.isArray(attachments) || !attachments.length || attachments.length > 32
  ) return undefined
  const enriched = nativeEnrichedText(text, context, true)
  if (!enriched || enriched.imagePaths.length !== attachments.length || enriched.visualInput.length) return undefined
  const byPath = new Map(attachments.map(v => [v.localPath, v.src]))
  if (byPath.size !== attachments.length) return undefined
  const images: [string, string][] = []
  let length = 0
  for (const path of enriched.imagePaths) {
    const match = /^.*\/codex-clipboard-[a-fA-F0-9-]{16,64}\.(png|jpe?g|webp|gif)$/iu.exec(path)
    const mime = match ? CLIPBOARD_IMAGE_MIME[match[1]!.toLowerCase()] : undefined
    if (!mime) return undefined
    const prefix = `data:${mime};base64,`
    const src = byPath.get(path)
    if (typeof src !== 'string' || !src.startsWith(prefix)) return undefined
    length += src.length
    if (length > 24_000_000) return undefined
    const data = src.slice(prefix.length)
    try {
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
      images.push([path, await hex(bytes)])
    } catch {
      return undefined
    }
  }
  const header = enriched.text.slice(0, -text.length - 1)
  const proof = compactQueueImageProof(
    cwd,
    settings.model,
    context.additionalContext,
    header,
    enriched.imagePaths,
    effort,
  )
  if (!proof) return undefined
  const encode = (value: string) => new TextEncoder().encode(value)
  return { shape: await hex(encode(proof)), bytes: await hex(encode(JSON.stringify(images))) }
}
