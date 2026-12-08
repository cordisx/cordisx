import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import type { ContinuationConfiguration } from '../packages/cli/src/launcher/channel-continuation-config.js'
import { ChannelAcpSessions } from '../packages/cli/src/launcher/channel-acp-sessions.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { OwnerDraftFileStore } from '../packages/cli/src/launcher/owner-draft-file-store.js'
import { createPlatformCodexDestination } from '../packages/cli/src/cli/platform-codex-continuation-destination.js'
import { platformContinuationNativeTool } from '../packages/cli/src/cli/platform-continuation-native-tool.js'
import { ServiceWebContinuationAuthority } from '../packages/cli/src/cli/service-web-continuation-authority.js'
import { acpFileInputs } from '../packages/cli/src/providers/acp-turn-files.js'
import { LocalAcpProvider } from '../packages/cli/src/providers/local-acp-provider.js'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])

const codexConfig: ContinuationConfiguration = {
  providerId: 'source-service',
  model: 'source-model',
  cwd: '/synthetic',
  serviceTier: null,
  approvalsReviewer: 'user',
  sandbox: { type: 'readOnly', networkAccess: false },
  permissionProfile: null,
  execution: { execution: 'read-only', approval: 'on-request', effort: 'high', workMode: 'default' },
}

const codexTarget = { providerId: 'aiden', modelId: 'gpt-6.1-terra' }

const codexStartResponse = {
  thread: { id: 'target-thread' },
  modelProvider: codexTarget.providerId,
  model: codexTarget.modelId,
  cwd: codexConfig.cwd,
  serviceTier: null,
  approvalsReviewer: 'user',
  approvalPolicy: 'on-request',
  reasoningEffort: 'high',
  sandbox: codexConfig.sandbox,
  activePermissionProfile: null,
}

describe('cross-runtime and cross-service attachment continuation', () => {
  it('creates and confirms a Codex cross-service continuation destination only on exact match and never retries on unknown', async () => {
    let calls = 0
    const created = await createPlatformCodexDestination({
      sourceThreadId: 'source-thread',
      sourceConfiguration: codexConfig,
      target: codexTarget,
      current: () => true,
      native: {
        request: async (method, params, before) => {
          calls += 1
          expect(method).toBe('thread/start')
          expect(before()).toBe(true)
          expect(params.modelProvider).toBe(codexTarget.providerId)
          expect(params.model).toBe(codexTarget.modelId)
          expect(params.sandbox).toBe('read-only')
          expect(params.approvalPolicy).toBe('on-request')
          expect((params.dynamicTools as { name: string }[])[0]?.name).toBe('cordisx_continuation_history')
          return codexStartResponse
        },
      },
    })
    expect(calls).toBe(1)
    expect(created).toEqual({ state: 'created', threadId: 'target-thread', confirmed: true })

    // Mismatched native approval policy must NOT be confirmed
    const mismatched = await createPlatformCodexDestination({
      sourceThreadId: 'source-thread',
      sourceConfiguration: codexConfig,
      target: codexTarget,
      current: () => true,
      native: { request: async () => ({ ...codexStartResponse, approvalPolicy: 'never' }) },
    })
    expect(mismatched).toEqual({ state: 'created', threadId: 'target-thread', confirmed: false })

    // Transport failure stays unknown and never retries
    let retryCount = 0
    const uncertain = await createPlatformCodexDestination({
      sourceThreadId: 'source-thread',
      sourceConfiguration: codexConfig,
      target: codexTarget,
      current: () => true,
      native: {
        request: async () => {
          retryCount += 1
          throw new Error('disconnected')
        },
      },
    })
    expect(retryCount).toBe(1)
    expect(uncertain).toEqual({ state: 'unknown' })
  })

  it('scopes cordisx_continuation_history native tool strictly to the confirmed destination turn', async () => {
    const baseCall = {
      tool: 'cordisx_continuation_history',
      namespace: null,
      threadId: 'destination',
      turnId: 'turn-1',
      callId: 'call-1',
      arguments: { limit: 100 },
    }
    let observedPage: unknown
    const ok = await platformContinuationNativeTool(baseCall, async (thread, turn) => {
      expect(thread).toBe('destination')
      expect(turn).toBe('turn-1')
      return {
        session: { providerId: 'aiden', remoteSessionId: thread },
        current: async () => true,
        read: async page => {
          observedPage = page
          return { items: ['confirmed-history'] }
        },
      }
    })
    expect(observedPage).toEqual({ limit: 32 })
    expect(ok?.success).toBe(true)
    expect(ok?.contentItems[0]?.text).toBe('{"items":["confirmed-history"]}')

    // Model cannot inject arbitrary source argument or read after owner changes
    let called = false
    const denied = await platformContinuationNativeTool({ ...baseCall, arguments: { source: 'other' } }, async () => {
      called = true
      return undefined
    })
    expect(denied?.success).toBe(false)
    expect(called).toBe(false)

    let active = true
    const revoked = await platformContinuationNativeTool(baseCall, async () => ({
      session: { providerId: 'aiden', remoteSessionId: 'destination' },
      current: async () => active,
      read: async () => {
        active = false
        return { items: ['stale'] }
      },
    }))
    expect(revoked?.success).toBe(false)
    expect(revoked?.contentItems[0]?.text).toBe('{"status":"unavailable"}')
  })

  it('never records or reconciles a false applied continuation when the target route changes mid-handoff', async () => {
    let route = 'route-1'
    let startCalls = 0
    const actor = { actorKey: 'owner', pluginId: 'conversations', profileId: 'default' }
    const source = { providerId: 'openai', remoteSessionId: 'source-1' }
    const target = { providerId: 'aiden', modelId: 'gpt-6.1-terra' }
    const destination = { providerId: 'aiden', remoteSessionId: 'dest-1' }
    const access = {
      actor,
      selection: { source, target },
      revision: 'rev-1',
      current: () => true,
      policyCurrent: () => true,
      allowsTarget: () => true,
    }
    const authority = new ServiceWebContinuationAuthority(
      {} as never,
      { inspectCodexSourceConfiguration: async () => undefined, isChannelSession: () => false },
      async () => route,
    )
    const applied = {
      ok: true as const,
      value: {
        contract: 'cordisx.platform-continuation-result/v1' as const,
        state: 'applied' as const,
        operationId: 'op-1',
        destination,
      },
    }
    const bound = authority.bind({
      start: async () => {
        startCalls += 1
        const auth = await authority.authorizeContinuation(actor, { source, target, cwd: '/synthetic', mode: 'linked' })
        expect(auth.authorized).toBe(true)
        route = 'route-2'
        return applied
      },
      reconcile: async () => applied,
    } as never)

    const result = await bound.start(access as never, { operationId: 'op-1', source, target, mode: 'linked' } as never)
    expect(result.ok && result.value.state).toBe('unknown')
    const replayed = await bound.reconcile(actor, { operationId: 'op-1' })
    expect(replayed.ok && replayed.value.state).toBe('unknown')
    expect(startCalls).toBe(1)
  })

  it('sends image-only attachments through ACP targets without local capability blocking and preserves draft files on upstream error', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'cordisx-cross-runtime-attach-'))
    tempDirs.push(home)

    const sha256 = createHash('sha256').update(PNG_BYTES).digest('hex')
    const owner = {
      profileId: 'default',
      identity: { source: 'https://github.com/cordisx/plugin-conversations', pluginId: 'conversations' },
    }
    const draftStore = new OwnerDraftFileStore(home, () => true)
    const sourceScope = { kind: 'session' as const, session: { providerId: 'openai', remoteSessionId: 'codex-source' } }
    const put = await draftStore.put(
      owner,
      sourceScope,
      { id: 'img-1', name: 'shot.png', mediaType: 'image/png', size: PNG_BYTES.length, sha256 },
      PNG_BYTES,
    )
    expect(put.status).toBe('ok')

    const files = {
      contract: 'cordisx.platform-turn-files/v1' as const,
      schemaVersion: 1 as const,
      expectedModelId: 'fixture-model',
      items: [{ name: 'shot.png', mediaType: 'image/png' as const, data: PNG_BYTES.toString('base64') }],
    }
    const converted = acpFileInputs('', files)
    expect(converted?.prompt).toBe('')
    expect(converted?.images).toHaveLength(1)

    const store = await ChannelConversationStore.open(path.join(home, 'channel-state.json'))
    const observedPrompts: unknown[] = []
    let failUpstream = true
    const originalStart = ChannelAcpWorker.start
    ChannelAcpWorker.start = (async () => ({
      create: async () => 'native-acp-session',
      resume: async () => {},
      close: async () => {},
      // Capability metadata explicitly declares image=false; Host must still attempt the send!
      supportsImageInput: () => false,
      transport: {
        request: async (_method: string, input: unknown) => {
          observedPrompts.push(input)
          if (failUpstream) throw new Error('upstream 502 error')
          return { stopReason: 'end_turn' }
        },
        notify: async () => {},
        closed: new Promise<void>(() => {}),
      },
    })) as unknown as typeof ChannelAcpWorker.start

    const sessions = new ChannelAcpSessions({
      store,
      config: async () => createDefaultHomeConfig(),
      env: {},
      managed: () => true,
      connect: async () => ({
        baseUrl: 'http://127.0.0.1:1',
        headers: { authorization: 'Bearer synthetic' },
        protocols: ['openai-responses'],
        dispose: () => {},
      }),
      onDispatch: () => {},
    })

    try {
      const prepared = await sessions.prepareSwitch({
        operationId: 'prepare-1',
        runtime: 'dsh',
        providerId: 'fixture',
        model: 'fixture-model',
        cwd: home,
        projectId: 'synthetic-project',
        allowed: async () => true,
        current: () => true,
        signal: new AbortController().signal,
      })
      expect(prepared.state).toBe('prepared')
      if (prepared.state !== 'prepared') return

      // Move draft file to confirmed destination scope and verify bytes/sha256 survive intact
      const destScope = {
        kind: 'session' as const,
        session: { providerId: 'acp-fixture', remoteSessionId: prepared.sessionId },
      }
      const moved = await draftStore.move(owner, sourceScope, destScope, 'img-1', sha256)
      expect(moved.status).toBe('ok')

      const providerConfig = {
        id: 'acp-fixture',
        displayName: 'Synthetic ACP',
        kind: 'local-acp' as const,
        enabled: true,
        stateDirectory: home,
        runtime: 'dsh' as const,
        serviceId: 'fixture',
        configPath: path.join(home, 'unused'),
      }
      const provider = new (LocalAcpProvider as any)(
        store,
        sessions,
        async () => {},
        {},
        providerConfig,
        async () => undefined,
      ) as LocalAcpProvider

      // Attempt 1: upstream errors -> image-only prompt omits empty text block, turn settles non-completed, draft stays intact!
      const attempt1 = await provider.submitTurn({
        session: destScope.session,
        message: '',
        files,
      })
      expect(attempt1.ok).toBe(true)
      if (!attempt1.ok) return
      for (
        let i = 0;
        i < 100 && sessions.completion(prepared.sessionId, attempt1.value.turnId, false).state === 'running';
        i++
      ) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(sessions.completion(prepared.sessionId, attempt1.value.turnId, false).state).toBe('uncertain')
      const readAfterError = await provider.readSession(destScope.session)
      expect(readAfterError.ok && readAfterError.value.turns.at(-1)?.state).toBe('unknown')
      expect((observedPrompts[0] as { prompt: Array<{ type: string; data?: string }> }).prompt).toEqual([
        { type: 'image', mimeType: 'image/png', data: PNG_BYTES.toString('base64') },
      ])

      // Draft attachment is still preserved on disk after upstream failure
      const retained = await draftStore.read(owner, destScope, 'img-1')
      expect(retained.status).toBe('ok')
      if (retained.status === 'ok') {
        expect(Buffer.from(retained.value.bytes)).toEqual(PNG_BYTES)
        expect(retained.value.file.sha256).toBe(sha256)
      }

      // Attempt 2: upstream succeeds with text + image on a fresh prepared session (since prior turn was uncertain)
      failUpstream = false
      const prepared2 = await sessions.prepareSwitch({
        operationId: 'prepare-2',
        runtime: 'dsh',
        providerId: 'fixture',
        model: 'fixture-model',
        cwd: home,
        projectId: 'synthetic-project',
        allowed: async () => true,
        current: () => true,
        signal: new AbortController().signal,
      })
      expect(prepared2.state).toBe('prepared')
      if (prepared2.state !== 'prepared') return

      const attempt2 = await provider.submitTurn({
        session: { providerId: providerConfig.id, remoteSessionId: prepared2.sessionId },
        message: 'describe this image',
        files,
      })
      expect(attempt2.ok).toBe(true)
      if (!attempt2.ok) return
      for (
        let i = 0;
        i < 100 && sessions.completion(prepared2.sessionId, attempt2.value.turnId, false).state === 'running';
        i++
      ) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(sessions.completion(prepared2.sessionId, attempt2.value.turnId, false).state).toBe('completed')
      expect((observedPrompts[1] as { prompt: Array<{ type: string; text?: string; data?: string }> }).prompt).toEqual([
        { type: 'text', text: 'describe this image' },
        { type: 'image', mimeType: 'image/png', data: PNG_BYTES.toString('base64') },
      ])
    } finally {
      ChannelAcpWorker.start = originalStart
      await sessions.close()
      await store.close()
    }
  })
})
