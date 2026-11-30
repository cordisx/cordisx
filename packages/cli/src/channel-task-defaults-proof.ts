import { type ChannelTaskConfig, parseChannelTaskConfig } from './launcher/channel-task-config.js'
import { normalizeRuntimeApprovalProof } from './runtime-approval-proof.js'

export type ChannelTaskDefaultsAction =
  | { readonly kind: 'config' | 'catalog' }
  | { readonly kind: 'save'; readonly config: ChannelTaskConfig; readonly expectedRevision: number }

export function normalizeChannelTaskDefaultsAction(value: unknown): ChannelTaskDefaultsAction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('channel-task-proof-invalid')
  const item = value as Record<string, unknown>
  if ((item.kind === 'config' || item.kind === 'catalog') && Object.keys(item).length === 1) {
    return { kind: item.kind }
  }
  if (
    item.kind !== 'save' || Object.keys(item).length !== 3
    || Object.keys(item).some(key => !['kind', 'config', 'expectedRevision'].includes(key))
    || !Number.isSafeInteger(item.expectedRevision) || Number(item.expectedRevision) < 0
  ) throw new Error('channel-task-proof-invalid')
  const config = parseChannelTaskConfig(item.config)
  if (new TextEncoder().encode(JSON.stringify(config)).byteLength > 48 * 1024) {
    throw new Error('channel-task-proof-invalid')
  }
  return { kind: 'save', config, expectedRevision: Number(item.expectedRevision) }
}

/** Bind an exact read or reviewed change to one Host document and request. */
export function normalizeChannelTaskDefaultsProof(value: unknown, target: 'standalone' | 'native') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('channel-task-proof-invalid')
  const item = value as Record<string, unknown>
  const action = normalizeChannelTaskDefaultsAction(item.action)
  const scope = normalizeRuntimeApprovalProof({ ...item, action: { kind: 'list' } }, target)
  return { ...scope, action }
}

export function channelTaskDefaultsProofBytes(
  value: unknown,
  target: 'standalone' | 'native',
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    `cordisx.channel-task-defaults-proof/v1\n${JSON.stringify(normalizeChannelTaskDefaultsProof(value, target))}`,
  )
}
