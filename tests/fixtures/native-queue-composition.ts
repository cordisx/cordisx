import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect, vi } from 'vitest'

import { NativeQueueAuthority } from '../../packages/cli/assets/launcher/native-queue-authority.mjs'
import { ensureHomeConfig } from '../../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../../packages/cli/src/launcher/chat-execution-preferences.js'
import { CodexChatConfiguration } from '../../packages/cli/src/launcher/codex-chat-configuration.js'
import { analyzeNativeSubmissionTransforms } from '../../packages/cli/src/launcher/native-submission-structure.js'
import { NativeProviderSelectionClient } from '../../packages/cli/src/renderer/native-provider-selection-client.js'
import { harness as intermediaryHarness } from './native-intermediary-harness.js'
import { harness as channelHarness } from './native-submission-channel-harness.js'
import { resources } from './native-submission-structure.js'

export const provider = { providerId: 'provider-b', model: 'model-b' }
export const threadId = 'queue-composition-thread'
export const queueId = 'queue-composition-row'
export const queuedText = 'synthetic queued follow-up'

// The fixture preserves the native queue row while using production CordisX transformations.
const queueResource = {
  url: 'app://-/assets/local-queue-composition.js',
  source: `
    async function enqueue(manager,thread,context,newId,metadata,execution) {
      return await ((fn)=>fn(context))(next=>manager.sendMessage({
        conversationId:thread,message:{id:newId(),text:next.input,
          context:{prompt:next.turnTrigger==='response_text_annotation'?'':next.input,__cordisxQueueAdmission:next.__cordisxQueueAdmission,__cordisxQueueKind:next.__cordisxQueueKind,additionalContext:next.additionalContext,workspaceRoots:next.workspaceRoots,responseTextAnnotations:next.responseTextAnnotations,threadReferences:next.threadReferences,addedFiles:next.addedFiles,attachmentOrder:next.attachmentOrder,selectedTextAttachments:next.selectedTextAttachments,...(next.turnTrigger===undefined?{}:{turnTrigger:next.turnTrigger}),...(next.preserveComposerDraft===undefined?{}:{preserveComposerDraft:next.preserveComposerDraft}),...(next.collaborationMode===undefined?{}:{collaborationMode:next.collaborationMode})},
          responsesapiClientMetadata:metadata,threadAccess:'local',createdAt:1,cwd:execution?.cwd,submissionOptions:execution?.options},
        options:execution?.options
      }));
    }
    globalThis.enqueue=enqueue;
  `,
}

// Native Desktop constructs this metadata from the current composer scope.
// The isolated fixture exposes the same structural factory for the adapter.
const metadataResource = {
  url: 'app://-/assets/queue-metadata-composition.js',
  source: `export const __webpack_modules__={metadata:function(e,t,n){n.d(t,{},{V:function(scope,host,extra){
    let value=host==='local'?(scope.get()?'thread_attachment':'true'):undefined;
    return {source:'codex',client_type:'desktop_app',...extra,browser_preview_history_requested:value};
  }})}};`,
}

export async function compose(input: {
  readonly builderAddsClientType: boolean
  readonly bindExecution?: boolean
  readonly changeExecutionDuringReservation?: boolean
  readonly changeExecutionDuringAuthorization?: boolean
  readonly observeExecutionDuringAuthorization?: boolean
  readonly mutateBeforeBindText?: string
  readonly mutateBeforeBindMetadata?: Record<string, unknown>
  readonly rawOverrides?: Record<string, unknown>
  readonly workspaceKind?: string
  readonly browserPreview?: string
  readonly additionalContext?: Record<string, { kind: string; value: string }>
  readonly unsynchronized?: boolean
  readonly wireAppendsNewline?: boolean
  readonly steer?: boolean
  readonly execution?: {
    readonly cwd: string
    readonly roots: string[]
    readonly options: Record<string, unknown>
    readonly wire: Record<string, unknown>
  }
  readonly annotations?: unknown[]
  readonly directAnnotation?: boolean
  readonly text?: string
  readonly threadReferences?: { hostId: string; threadId: string }[]
  readonly addedFiles?: { label: string; path: string; fsPath: string }[]
  readonly attachmentOrder?: string[]
  readonly selectedTextAttachments?: unknown[]
  readonly turnTrigger?: string
}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-queue-composition-'))
  const configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({
    file: path.join(root, 'execution.json'),
    configPath,
    appId: 'codex',
    profileId: 'default',
  })
  // These normal execution defaults must be prepared by the same native
  // chatControl path as a real Desktop turn before the queue gate sees it.
  await preferences.setDefaults({ execution: 'workspace-write', approval: 'never', effort: 'low' }, 0)
  await preferences.set('local', threadId, { execution: 'workspace-write', approval: 'never', effort: 'low' }, 0)
  await preferences.observe(threadId, {
    cwd: root,
    modelProvider: provider.providerId,
    model: provider.model,
    sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [root] },
    approvalPolicy: 'never',
  })
  const configFile = path.join(root, 'chat-configuration.json')
  await writeFile(
    configFile,
    JSON.stringify({
      schema: 'cordisx.codex-chat-configuration/v1',
      records: {
        [threadId]: {
          revision: 1,
          application: 'applied',
          project: { projectId: 'fixture-project', cwd: root, roots: [root] },
        },
      },
    }),
  )
  const configuration = await CodexChatConfiguration.open({
    preferences,
    file: configFile,
    catalog: async () => [{
      ...provider,
      pluginId: 'remote-terminal-provider',
      models: [{ id: provider.model, label: provider.model, aliases: [] }],
    }],
    headlessProjects: {
      project: async () => ({ projectId: 'fixture-project', cwd: root, roots: [root] }),
    } as never,
    request: async (method: string) => {
      const thread = {
        id: threadId,
        cwd: root,
        modelProvider: provider.providerId,
        model: provider.model,
        status: { type: 'idle' },
      }
      if (method === 'thread/read') return { thread }
      if (method === 'thread/resume') {
        return {
          thread,
          cwd: root,
          model: provider.model,
          modelProvider: provider.providerId,
          sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [root] },
          approvalPolicy: 'never',
        }
      }
      throw new Error(`Unexpected native configuration request: ${method}`)
    },
  })
  const executionPrepare = vi.spyOn(preferences, 'prepare')
  const native = await intermediaryHarness()
  if (input.bindExecution !== false) native.server.bindChatExecution(preferences)
  native.server.bindUnmarkedProviderGuard(async () => false)
  let channel: Awaited<ReturnType<typeof channelHarness>>
  try {
    channel = await channelHarness({
      realController: true,
      catalog: () => [{
        ...provider,
        pluginId: 'remote-terminal-provider',
        label: 'Remote',
        models: [{
          id: provider.model,
          label: provider.model,
          aliases: [],
        }],
      }],
    })
  } catch (error) {
    await native.close()
    await configuration.close()
    await preferences.close()
    await rm(root, { recursive: true, force: true })
    throw error
  }
  try {
    const scope = { ...channel.draft, composerId: 'queue-composer', threadId }
    channel.setLive(scope)
    await channel.channel.selectionRead({ scope, effective: provider })
    const dependencies = {
      scopeIdentity: (value: typeof scope) => JSON.stringify(value),
      checkScope: (value: typeof scope) => JSON.stringify(value) === JSON.stringify(scope),
      selectionSnapshot: () => ({ ...provider, threadId, revision: '1', pending: false }),
      resolveRemote: () => ({ id: 'fixture-owner', generation: 'owner-generation' }),
      prepareLease: () => ({
        serviceFingerprint: 'c'.repeat(64),
        privateConfig: {
          'model_providers.provider-b': { base_url: 'http://127.0.0.1:19999/v1', wire_api: 'responses' },
        },
      }),
      validateLease: () => true,
      disposeLease: () => {},
      readThread: () => ({
        threadId,
        exists: true,
        ...provider,
        idle: !input.steer,
        ...(input.steer ? { activeTurnId: 'active-turn' } : {}),
      }),
      canReplay: () => true,
    }
    const authority = new NativeQueueAuthority({ directory: path.join(root, 'queue'), dependencies })
    const bind = vi.spyOn(authority, 'bind')
    const reserveOriginal = authority.reserve.bind(authority)
    const reserve = vi.spyOn(authority, 'reserve')
    if (input.changeExecutionDuringReservation) {
      reserve.mockImplementation(async request => {
        const result = await reserveOriginal(request)
        await preferences.set('local', threadId, { execution: 'read-only' }, 1)
        return result
      })
    }
    const authorizeOriginal = authority.authorize.bind(authority)
    const authorize = vi.spyOn(authority, 'authorize')
    let concurrentSetting: Promise<unknown> | undefined
    let settledInsideAuthorization = false
    if (input.changeExecutionDuringAuthorization) {
      authorize.mockImplementation(async requestId => {
        concurrentSetting = preferences.set('local', threadId, { execution: 'read-only' }, 1)
        let settled = false
        void concurrentSetting.then(() => {
          settled = true
        }, () => {
          settled = true
        })
        const authorized = await authorizeOriginal(requestId)
        settledInsideAuthorization = settled
        return authorized
      })
    }
    if (input.observeExecutionDuringAuthorization) {
      authorize.mockImplementationOnce(async requestId => {
        concurrentSetting = preferences.observe(threadId, { sandbox: { type: 'readOnly' } })
        void concurrentSetting.catch(() => undefined)
        return await authorizeOriginal(requestId)
      })
    }
    channel.authority.bindQueueAuthority({
      isRemote: selection => selection.providerId === provider.providerId,
      prepare: (value, action) => authority.prepare(value, action),
      bind: (value, admission, thread, row, digest, textDigest, contextDigest) =>
        authority.bind(value, admission, thread, row, digest, textDigest, contextDigest),
    })
    native.server.bindQueueAuthority(authority)
    let clientIdle = input.unsynchronized === true
    let clientModel = provider.model
    const client = new NativeProviderSelectionClient(
      channel.channel,
      () => ({
        scope,
        idle: clientIdle,
        effective: { ...provider, model: clientModel },
        nativeControlSignature: 'same-control',
      }),
      vi.fn(),
      async () => {
        if (input.unsynchronized) throw new Error('native control not ready')
      },
    )
    await client.refresh()
    clientIdle = false
    if (input.unsynchronized) clientModel = 'stale-renderer-model'
    const world: Record<string, any> = {
      crypto,
      setTimeout,
      clearTimeout,
      updateModel: async () => true,
      __cordisxNativeSubmitHook: client.submitHook,
      __cordisxNativeQueueBind: client.bindQueue,
    }
    const nativeResources = resources()
    const source = input.browserPreview === undefined ? [...nativeResources, queueResource] : [
      {
        ...nativeResources[0]!,
        source: `export const __webpack_modules__={composer:function(e,t,n){${
          nativeResources[0]!.source.replace(
            'async function submit({',
            'async function submit({scope:scope,threadReferenceHostId:host,artifactFollowupAttributions:n,',
          )
        }}};globalThis.syntheticFactories=__webpack_modules__;`,
      },
      nativeResources[1]!,
      metadataResource,
      queueResource,
    ]
    for (const transform of analyzeNativeSubmissionTransforms(source).transforms) {
      const transformed = transform.transform(source.find(item => item.url === transform.url)!.source).source
      runInNewContext(transformed.replace('export const __webpack_modules__=', 'const __webpack_modules__='), world)
    }
    if (input.browserPreview !== undefined) {
      world.syntheticFactories.composer({}, {}, (id: string) => {
        if (id !== 'metadata') throw new Error('Unexpected native module')
        return {
          V: (scope: { get(): boolean }, host: string) => ({
            source: 'codex',
            client_type: 'desktop_app',
            browser_preview_history_requested: host === 'local'
              ? scope.get() ? 'thread_attachment' : 'true'
              : undefined,
          }),
        }
      })
    }
    const context = await world.submit({
      clearStopTurnConfirmation: () => undefined,
      composerController: { getText: () => input.text ?? queuedText },
      submitTarget: { type: 'local' },
      isResponseInProgress: true,
      conversationId: threadId,
      ...(input.browserPreview === undefined ? {} : {
        scope: { get: () => input.browserPreview === 'thread_attachment' },
        threadReferenceHostId: 'local',
        artifactFollowupAttributions: [],
      }),
      options: { input: input.text ?? queuedText, followUpSubmitAction: input.steer ? 'steer' : 'queue' },
    })
    expect(context?.__cordisxQueueAdmission).toBeTypeOf('string')
    const initialMetadata = input.mutateBeforeBindMetadata
      ?? {
        ...(input.builderAddsClientType ? {} : { client_type: 'desktop_app' }),
        ...(input.browserPreview === undefined ? {} : {
          source: 'codex',
          browser_preview_history_requested: input.browserPreview,
        }),
      }
    const finalContext = {
      ...context,
      ...(input.mutateBeforeBindText === undefined ? {} : { input: input.mutateBeforeBindText }),
      ...(input.additionalContext === undefined ? {} : { additionalContext: input.additionalContext }),
      ...(input.execution === undefined ? {} : { workspaceRoots: input.execution.roots }),
      ...(input.annotations === undefined ? {} : { responseTextAnnotations: input.annotations }),
      ...(input.addedFiles === undefined ? {} : { addedFiles: input.addedFiles }),
      ...(input.attachmentOrder === undefined ? {} : { attachmentOrder: input.attachmentOrder }),
      ...(input.selectedTextAttachments === undefined
        ? {}
        : { selectedTextAttachments: input.selectedTextAttachments }),
      ...(input.turnTrigger === undefined ? {} : { turnTrigger: input.turnTrigger }),
      ...(input.threadReferences === undefined
        ? {}
        : { threadReferences: input.threadReferences, turnTrigger: 'composer' }),
      ...(input.directAnnotation
        ? {
          turnTrigger: 'response_text_annotation',
          preserveComposerDraft: true,
          collaborationMode: input.execution?.options.collaborationMode ?? {
            mode: 'default',
            settings: { developer_instructions: null, model: provider.model, reasoning_effort: 'low' },
          },
        }
        : {}),
    }
    const request = await world.enqueue(
      { sendMessage: async (value: unknown) => value },
      threadId,
      finalContext,
      () => queueId,
      initialMetadata,
      input.execution,
    )
    if (input.steer) expect(request.message.context.requiresLocalPreparation).toBeUndefined()
    else expect(request.message.context.requiresLocalPreparation).toBe(true)
    const wireMetadata = {
      ...request.message.responsesapiClientMetadata,
      client_type: 'desktop_app',
      ...(input.workspaceKind === undefined ? {} : { workspace_kind: input.workspaceKind }),
    }
    if (input.steer) {
      native.send({
        id: 'fixture-active',
        method: 'fixture/native-event',
        params: { event: { method: 'turn/started', params: { threadId, turn: { id: 'active-turn' } } } },
      })
      expect(JSON.parse(await native.read())).toMatchObject({ method: 'turn/started', params: { threadId } })
      expect(JSON.parse(await native.read())).toMatchObject({ id: 'fixture-active', result: {} })
    }
    native.send({
      id: 'queue-first',
      method: input.steer ? 'turn/steer' : 'turn/start',
      params: {
        threadId,
        clientUserMessageId: request.message.id,
        input: [{
          type: 'text',
          text: request.message.text + (input.wireAppendsNewline ? '\n' : ''),
          text_elements: [],
        }],
        responsesapiClientMetadata: wireMetadata,
        ...(input.steer ? { expectedTurnId: 'active-turn' } : {}),
        ...(input.additionalContext === undefined ? {} : { additionalContext: input.additionalContext }),
        ...input.execution?.wire,
        ...input.rawOverrides,
      },
    })
    return {
      read: native.read,
      send: native.send,
      wireMetadata,
      root,
      async concurrentResult() {
        await concurrentSetting
        return { settledInsideAuthorization, state: preferences.read('local', threadId) }
      },
      async restoreExecution() {
        await concurrentSetting
        await preferences.observe(threadId, {
          cwd: root,
          modelProvider: provider.providerId,
          model: provider.model,
          sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [root] },
          approvalPolicy: 'never',
        })
      },
      async diagnostic() {
        const prepared = executionPrepare.mock.results[0]?.value
        const result = prepared ? await Promise.resolve(prepared).catch(() => undefined) : undefined
        const preparationError = prepared
          ? await Promise.resolve(prepared).then(
            () => undefined,
            error => error instanceof Error ? error.message : 'unknown',
          )
          : undefined
        const fields = result?.params ?? {}
        const reserveResult = reserve.mock.results[0]?.value
        const reserved = reserveResult
          ? await Promise.resolve(reserveResult).then(() => 'resolved', () => 'rejected')
          : 'not-called'
        const issued = bind.mock.results[0]?.value
        const ticket = issued ? await Promise.resolve(issued).then(value => value.ticket, () => undefined) : undefined
        const reservation = reserve.mock.calls[0]?.[0]
        return {
          executionPrepareCalls: executionPrepare.mock.calls.length,
          preparationError,
          preparedKeys: Object.keys(fields),
          preparedConfigKeys: Object.keys(fields.config ?? {}),
          preparedCwdMatches: fields.cwd === root,
          preparedSandboxType: fields.sandboxPolicy?.type,
          preparedApproval: fields.approvalPolicy,
          preparedEffort: fields.effort,
          reserveCalls: reserve.mock.calls.length,
          reserveResult: reserved,
          ticketMatches: ticket === reservation?.ticket,
          digestMatches: bind.mock.calls[0]?.[4] === reservation?.payloadDigest,
          contextMatches: bind.mock.calls[0]?.[6] === reservation?.contextDigest,
          threadMatches: bind.mock.calls[0]?.[2] === reservation?.threadId,
          queueMatches: bind.mock.calls[0]?.[3] === reservation?.queueId,
          authorizeCalls: authorize.mock.calls.length,
        }
      },
      async close() {
        client.dispose()
        await channel.installed.dispose()
        await channel.actual.dispose()
        await native.close()
        await concurrentSetting
        await configuration.close()
        await preferences.close()
        await rm(root, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await channel.installed.dispose()
    await channel.actual.dispose()
    await native.close()
    await configuration.close()
    await preferences.close()
    await rm(root, { recursive: true, force: true })
    throw error
  }
}
