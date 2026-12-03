import { expect, it } from 'vitest'
import { nativeQueueAssociatedAnnotations } from '../packages/cli/assets/launcher/native-queue-annotations.mjs'
import { nativeQueueExecutionFromRow } from '../packages/cli/assets/launcher/native-queue-normalize.mjs'
import { prepareNativeQueueBinding } from '../packages/cli/src/renderer/native-queue-bind-prepare.js'
import { nativeQueueContextDigest } from '../packages/cli/src/renderer/native-queue-payload.js'
import { queuedAnnotation } from './fixtures/native-queue-annotation.js'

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
