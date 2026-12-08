import { describe, expect, it, vi } from 'vitest'
import {
  discoverNativeMessageSend,
  inspectNativeMessageRoute,
} from '../packages/cli/src/launcher/native-message-discovery.js'
import type { SessionNativeOperations } from '../packages/cli/src/launcher/session-native-operations.js'

const scope = { source: 'source', target: 'target', turn: 'turn' }
const metadata = { 'openai/threadId': scope.source, 'openai/turnId': scope.turn }
const idle = { thread: { id: scope.target, modelProvider: 'provider-a', model: 'model-a', status: { type: 'idle' } } }
const ports = () => ({
  read: vi.fn().mockResolvedValue(idle),
  ordinary: vi.fn().mockResolvedValue(false),
  route: vi.fn().mockResolvedValue(true),
  binding: vi.fn().mockResolvedValue('secret-binding-stamp'),
})
const authority = () => ({
  attachedCodexMessages: vi.fn().mockResolvedValue(true),
  inspectMessageRoute: vi.fn().mockResolvedValue('ordinary'),
  sessionTools: {} as SessionNativeOperations,
  sessionTurnGuard: vi.fn().mockResolvedValue(undefined),
})

describe('read-only native send discovery', () => {
  it('reports launch registration without inspecting sessions or using a receipt', async () => {
    const a = authority()
    expect(await discoverNativeMessageSend(a, undefined, undefined, undefined)).toMatchObject({
      registeredTools: ['session_send', 'send_message'],
      automaticFallback: false,
      decisionBinding: 'same-owner-native-mcp-invocation',
      externalDecisionReceipt: 'unsupported',
      conversationTextReceipt: 'unsupported',
    })
    expect((await discoverNativeMessageSend({}, undefined, undefined, undefined)).registeredTools).toEqual([])
    expect(a.inspectMessageRoute).not.toHaveBeenCalled()
  })
  it('returns a tool only inside the same live source, target and owner scope', async () => {
    const a = authority()
    const result = await discoverNativeMessageSend(a, scope.target, metadata, async () => true)
    expect(result).toMatchObject({
      target: {
        sessionId: scope.target,
        state: 'ordinary',
        preferredTool: 'session_send',
      },
    })
    expect(a.inspectMessageRoute).toHaveBeenCalledWith(scope)
    a.attachedCodexMessages.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await discoverNativeMessageSend(a, scope.target, metadata, async () => true)).toMatchObject({
      target: { state: 'unavailable', preferredTool: null },
    })
  })
  it('does not observe unauthorized, same-source or Channel targets', async () => {
    const a = authority()
    const unavailable = { target: { state: 'unavailable', preferredTool: null } }
    for (
      const [target, meta] of [[scope.source, metadata], [scope.target, undefined], [scope.target, {
        ...metadata,
        'cordisx/channelContext': 'bound',
      }]] as const
    ) {
      expect(await discoverNativeMessageSend(a, target, meta, async () => true)).toMatchObject(unavailable)
    }
    a.sessionTurnGuard.mockResolvedValue('out-of-scope')
    expect(await discoverNativeMessageSend(a, scope.target, metadata, async () => true)).toMatchObject(unavailable)
    expect(a.inspectMessageRoute).not.toHaveBeenCalled()
  })
  it('reports ordinary and remote routes only after matching native observations', async () => {
    const p = ports()
    p.ordinary.mockResolvedValueOnce(true)
    expect(await inspectNativeMessageRoute(scope, p)).toBe('ordinary')
    expect(p.route).not.toHaveBeenCalled()
    expect(await inspectNativeMessageRoute(scope, p)).toBe('ordinary')
    expect(p.binding).toHaveBeenCalledWith({
      threadId: scope.target,
      providerId: 'provider-a',
      model: 'model-a',
      source: scope.source,
      turn: scope.turn,
    })
    p.read.mockResolvedValueOnce(idle).mockResolvedValueOnce({ thread: { ...idle.thread, model: 'different' } })
    expect(await inspectNativeMessageRoute(scope, p)).toBe('unavailable')
  })
  it('withholds the conditional choice for a busy target, stale lease or missing route', async () => {
    const p = ports()
    p.read.mockResolvedValueOnce({ thread: { ...idle.thread, status: { type: 'active' } } })
    expect(await inspectNativeMessageRoute(scope, p)).toBe('busy')
    p.route.mockResolvedValueOnce(false)
    expect(await inspectNativeMessageRoute(scope, p)).toBe('unavailable')
    expect(p.binding).not.toHaveBeenCalled()
    p.binding.mockResolvedValueOnce(undefined)
    expect(await inspectNativeMessageRoute(scope, p)).toBe('unavailable')
    p.ordinary.mockResolvedValueOnce('provider-unavailable')
    expect(await inspectNativeMessageRoute(scope, p)).toBe('unavailable')
  })
  it('admits resumable notLoaded persisted threads as ordinary while rejecting unavailable providers or state drift', async () => {
    const p = ports()
    const notLoaded = { thread: { ...idle.thread, status: { type: 'notLoaded' } } }
    p.read.mockResolvedValue(notLoaded)
    p.route.mockResolvedValue(false)
    p.binding.mockResolvedValue(undefined)
    // Remote provider persisted thread on disk (not loaded yet -> no active transport route yet)
    expect(await inspectNativeMessageRoute(scope, p)).toBe('ordinary')
    expect(p.route).not.toHaveBeenCalled()
    expect(p.binding).not.toHaveBeenCalled()
    // Ordinary/local provider persisted thread on disk
    p.ordinary.mockResolvedValueOnce(true)
    expect(await inspectNativeMessageRoute(scope, p)).toBe('ordinary')
    // Unavailable provider still rejected
    p.ordinary.mockResolvedValueOnce('provider-unavailable')
    expect(await inspectNativeMessageRoute(scope, p)).toBe('unavailable')
    // Concurrent transition to active between reads still rejected
    p.read.mockResolvedValueOnce(notLoaded).mockResolvedValueOnce({
      thread: { ...idle.thread, status: { type: 'active' } },
    })
    expect(await inspectNativeMessageRoute(scope, p)).toBe('unavailable')
  })
})
