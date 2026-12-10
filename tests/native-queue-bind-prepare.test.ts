import { expect, it } from 'vitest'
import { nativeQueueAssociatedAnnotations } from '../packages/cli/assets/launcher/native-queue-annotations.mjs'
import { nativeQueueExecutionFromRow } from '../packages/cli/assets/launcher/native-queue-normalize.mjs'
import { prepareNativeQueueBinding } from '../packages/cli/src/renderer/native-queue-bind-prepare.js'
import { nativeQueueContextDigest } from '../packages/cli/src/renderer/native-queue-payload.js'
import { queuedAnnotation } from './fixtures/native-queue-annotation.js'
import { inspectNativeQueueWire } from '../packages/cli/assets/launcher/native-queue-wire.mjs'

it('admits a busy Desktop row with optional fields and an execution-bound sidebar project', async () => {
  const collaborationMode = {
    mode: 'default',
    settings: { developer_instructions: null, model: 'model', reasoning_effort: 'high' },
  }
  const options = {
    executionHostId: 'local',
    agentMode: 'full-access',
    permissionProfileId: ':danger-full-access',
    shouldSendPermissionOverrides: false,
    usePermissionSelection: false,
    permissionSelection: null,
    serviceTier: null,
    collaborationMode,
  }
  const context = {
    prompt: 'synthetic follow-up',
    __cordisxQueueKind: 'queue',
    __cordisxQueueAdmission: 'admission',
    localProjectId: 'project',
    workspaceRoots: ['/project'],
    turnTrigger: 'composer',
    messageThreadId: undefined,
    mcpAppModelContextAttachments: undefined,
    futureNativeOptional: undefined,
    inSpace: false,
    usedDictation: false,
  }
  const input = {
    threadId: 'thread',
    queueId: 'row',
    text: context.prompt,
    context,
    metadata: { source: 'codex', message_submission_source: undefined, in_space: 'false' },
    cwd: '/project',
    options,
    submissionOptions: options,
    admission: 'admission',
  }
  const before = structuredClone(input)
  const binding = await prepareNativeQueueBinding(input)
  expect(binding).toBeDefined()
  expect(input).toEqual(before)
  const request = {
    id: 1,
    method: 'turn/start',
    params: {
      threadId: 'thread',
      clientUserMessageId: 'row',
      model: 'model',
      input: [{ type: 'text', text: context.prompt, text_elements: [] }],
      collaborationMode,
      permissions: ':danger-full-access',
      environments: [{ environmentId: 'local', cwd: '/project', runtimeWorkspaceRoots: ['/project'] }],
      responsesapiClientMetadata: {
        source: 'codex',
        client_type: 'desktop_app',
        'cordisx.queue_intent': 'a'.repeat(43),
      },
    },
  }
  expect(inspectNativeQueueWire(request)).toMatchObject({
    payloadDigest: binding!.payloadDigest,
    contextDigest: binding!.contextDigest,
  })
  const changed = structuredClone(request)
  changed.params.environments[0]!.runtimeWorkspaceRoots = ['/other']
  expect(inspectNativeQueueWire(changed).contextDigest).not.toBe(binding!.contextDigest)
  expect(await prepareNativeQueueBinding({ ...input, threadId: '' })).toBeUndefined()
  expect(
    await prepareNativeQueueBinding({ ...input, cwd: undefined, options: undefined, submissionOptions: undefined }),
  )
    .toBeUndefined()
  expect(await prepareNativeQueueBinding({ ...input, context: { ...context, futureNativeOptional: 'hidden' } }))
    .toBeUndefined()
  expect(
    await prepareNativeQueueBinding({
      ...input,
      submissionOptions: {
        ...options,
        collaborationMode: {
          ...collaborationMode,
          settings: { ...collaborationMode.settings, reasoning_effort: 'low' },
        },
      },
    }),
  ).toBeUndefined()
})

it('preserves the original queue context when promoting an annotated message', async () => {
  const collaborationMode = {
    mode: 'default',
    settings: { developer_instructions: null, model: 'model', reasoning_effort: 'high' },
  }
  const options = {
    executionHostId: 'local',
    agentMode: 'full-access',
    permissionProfileId: ':danger-full-access',
    shouldSendPermissionOverrides: false,
    usePermissionSelection: false,
    permissionSelection: null,
    serviceTier: null,
    collaborationMode,
  }
  const context = {
    prompt: 'hello',
    __cordisxQueueKind: 'steer',
    __cordisxQueueAdmission: 'admission',
    turnTrigger: 'composer',
    workspaceRoots: ['/project'],
    responseTextAnnotations: queuedAnnotation,
    additionalContext: { selected_page: { kind: 'untrusted', value: 'page' } },
  }
  const input = {
    threadId: 'thread',
    queueId: 'row',
    text: 'hello',
    context,
    cwd: '/project',
    options,
    submissionOptions: options,
    admission: 'admission',
    previousTicket: 'a'.repeat(43),
  }
  const binding = await prepareNativeQueueBinding(input)
  const execution = nativeQueueExecutionFromRow(input.cwd, context, options, options)!
  const annotations = nativeQueueAssociatedAnnotations('queue', context)!
  expect(binding?.previous).toEqual({
    ticket: input.previousTicket,
    contextDigest: await nativeQueueContextDigest(context.additionalContext, 'queue', execution, annotations),
  })
  expect(binding?.contextDigest).not.toBe(binding?.previous?.contextDigest)
  expect(await prepareNativeQueueBinding({ ...input, submissionOptions: { ...options, agentMode: 'restricted' } }))
    .toBeUndefined()
  expect(await prepareNativeQueueBinding({ ...input, previousTicket: 'invalid' })).toBeUndefined()
})

it('admits an execution-proven project steer without copying permissions into its minimal native wire', async () => {
  const collaborationMode = {
    mode: 'default',
    settings: { developer_instructions: null, model: 'model', reasoning_effort: 'high' },
  }
  const options = {
    executionHostId: 'local',
    agentMode: 'full-access',
    permissionProfileId: ':danger-full-access',
    shouldSendPermissionOverrides: false,
    usePermissionSelection: false,
    permissionSelection: null,
    serviceTier: null,
    collaborationMode,
  }
  const context = {
    prompt: 'synthetic steer',
    localProjectId: 'project',
    workspaceRoots: ['/project'],
    __cordisxQueueKind: 'steer',
    turnTrigger: 'composer',
    inSpace: false,
    usedDictation: false,
  }
  const input = {
    threadId: 'thread',
    queueId: 'row',
    text: context.prompt,
    context,
    cwd: '/project',
    options,
    submissionOptions: options,
    admission: 'admission',
    metadata: { source: 'codex', client_type: 'desktop_app' },
  }
  const binding = await prepareNativeQueueBinding(input)
  expect(binding).toBeDefined()
  expect(
    inspectNativeQueueWire({
      id: 1,
      method: 'turn/steer',
      params: {
        threadId: 'thread',
        clientUserMessageId: 'row',
        expectedTurnId: 'turn',
        input: [{ type: 'text', text: context.prompt, text_elements: [] }],
        responsesapiClientMetadata: {
          source: 'codex',
          client_type: 'desktop_app',
          'cordisx.queue_intent': 'a'.repeat(43),
        },
      },
    }),
  )
    .toMatchObject({ payloadDigest: binding!.payloadDigest, contextDigest: binding!.contextDigest })
  expect(await prepareNativeQueueBinding({ ...input, options: undefined })).toBeUndefined()
  expect(
    await prepareNativeQueueBinding({ ...input, submissionOptions: { ...options, permissionProfileId: ':read-only' } }),
  ).toBeUndefined()
})

it('promotes an empty-text annotated queue row to steer and rejects empty text without annotations', async () => {
  const collaborationMode = {
    mode: 'default',
    settings: { developer_instructions: null, model: 'model', reasoning_effort: 'high' },
  }
  const options = {
    executionHostId: 'local',
    agentMode: 'full-access',
    permissionProfileId: ':danger-full-access',
    shouldSendPermissionOverrides: false,
    usePermissionSelection: false,
    permissionSelection: null,
    serviceTier: null,
    collaborationMode,
  }
  const context = {
    prompt: '',
    __cordisxQueueKind: 'steer',
    __cordisxQueueAdmission: 'admission',
    turnTrigger: 'composer',
    workspaceRoots: ['/project'],
    responseTextAnnotations: queuedAnnotation,
  }
  const binding = await prepareNativeQueueBinding({
    threadId: 'thread',
    queueId: 'row',
    text: '',
    context,
    cwd: '/project',
    options,
    submissionOptions: options,
    admission: 'admission',
    previousTicket: 'a'.repeat(43),
  })
  const execution = nativeQueueExecutionFromRow('/project', context, options, options)!
  const annotations = nativeQueueAssociatedAnnotations('queue', context)!
  expect(binding?.previous).toEqual({
    ticket: 'a'.repeat(43),
    contextDigest: await nativeQueueContextDigest(undefined, 'queue', execution, annotations),
  })
  const phases: [string, string][] = []
  expect(
    await prepareNativeQueueBinding({
      threadId: 'thread',
      queueId: 'row',
      text: '',
      context: { ...context, responseTextAnnotations: [] },
      cwd: '/project',
      options,
      submissionOptions: options,
      admission: 'admission',
    }, (phase, state) => phases.push([phase, state])),
  ).toBeUndefined()
  expect(phases).toContainEqual(['queue-bind-context', 'failed'])
})
