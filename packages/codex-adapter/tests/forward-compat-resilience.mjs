import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { analyzeNativeSubmissionTransforms, bundle } from '../dist/adapter.mjs'
import { resources } from './native-submission-structure.mjs'

const submissionModule = () => bundle.modules.find(module => module.id === 'submission')

test('lazy wire request accepts arbitrary future shallow-spread fields without allowlist updates', async () => {
  const scripts = resources()
  scripts[1].source = scripts[1].source.replace(
    'let wire=normalizeWire(prepared.request,manager.requestClient.getAppServerVersion());',
    `let makeWire=()=>{let current=prepared.request;`
      + `current={...current,newFutureField:'vNext',anotherPatch:{...extraPatch,nested:1},telemetry:getTelemetry()};`
      + `current={...current,responsesapiClientMetadata:{...current.responsesapiClientMetadata,future_hdr:'ok'}};`
      + `return normalizeWire(current,manager.requestClient.getAppServerVersion());};`,
  ).replace("manager.sendRequest('turn/start',wire)", "manager.sendRequest('turn/start',makeWire())")

  const result = analyzeNativeSubmissionTransforms(scripts)
  assert.equal(result.degraded.length, 0)
  const world = {
    extraPatch: { a: 1 },
    getTelemetry: () => ({ build: '27.0101' }),
    normalizeWire: request => ({ ...request, config: { native: true } }),
    updateModel: async () => true,
    createNativeThread: async () => ({ conversationResponse: { model: 'm' } }),
    __cordisxNativeSubmissionActivate: () => {},
  }
  for (const transform of result.transforms) {
    const script = scripts.find(item => item.url === transform.url)
    runInNewContext(transform.transform(script.source).source, world)
  }
  const token = 'synthetic-future-token-01'
  const sent = await world.dispatch({
    manager: {
      getConversation: () => ({}),
      requestClient: { getAppServerVersion: () => '27.0' },
      sendRequest: async (_method, req) => req,
    },
    operation: {
      request: {
        input: 'hi',
        config: { 'cordisx.operation_token': token },
        responsesapiClientMetadata: { 'cordisx.operation_token': token },
      },
    },
  })
  assert.equal(sent.newFutureField, 'vNext')
  assert.deepEqual({ ...sent.anotherPatch }, { a: 1, nested: 1 })
  assert.deepEqual({ ...sent.telemetry }, { build: '27.0101' })
  assert.equal(sent.config['cordisx.operation_token'], token)
  assert.equal(sent.responsesapiClientMetadata['cordisx.operation_token'], token)
  assert.equal(sent.responsesapiClientMetadata.future_hdr, 'ok')
})

test('unrecognized future side-chat gate degrades only side-chat and keeps core submission ready', () => {
  const scripts = [
    ...resources(),
    {
      url: 'app://-/assets/future-side-chat.js',
      source: `async function create(u){
        const attached = u && !supports('persistentSideChats', v);
        return fork({sourceConversationId:'p',...attached?{attachToSource:!0}:{ephemeral:!0},developerInstructions:'x',sideConversation:!0,sideConversationParentNavigationPath:'r'});
      }`,
    },
  ]
  const result = submissionModule().analyze({
    appVersion: '27.0101',
    buildNumber: '99999',
    resources: scripts,
    transforms: [],
  })
  assert(result.transforms.length >= 2)
  assert(result.degraded.some(entry => entry.capability === 'side-chat' && entry.module === 'submission'))
})

test('broken secondary capability inside submission degrades cleanly without failing core submission', () => {
  const scripts = resources()
  // Inject duplicate interrupted-resume callbacks (causes claimCapability duplicate error inside secondary pass).
  const resumeCallback =
    `globalThis.r1=()=>{const thread='t';return thread!=null&&ready(thread)&&nativeResume(scope,scope.get(k,thread),thread,{collaborationMode:m,turnTrigger:'resume_interrupted_task'}).catch(()=>{}).finally(()=>{})};`
  scripts.push({
    url: 'app://-/assets/broken-secondary.js',
    source: resumeCallback + resumeCallback.replace('r1', 'r2'),
  })
  const result = analyzeNativeSubmissionTransforms(scripts)
  assert(result.transforms.length >= 2)
  assert(result.degraded.some(entry => entry.capability === 'interrupted-resume-submission'))
  assert(!result.transforms.some(transform => transform.url === 'app://-/assets/broken-secondary.js'))
})

test('partial core hook absence degrades unmatched non-essential core hook while keeping submit-guard + final-dispatch active', () => {
  const scripts = resources()
  // Remove draft-config-forward completely (simulating future Codex inlining createInput).
  scripts[1].source = scripts[1].source.replace(
    /function createInput\(input\) \{[\s\S]*?\n\}/u,
    '',
  )
  const result = analyzeNativeSubmissionTransforms(scripts)
  assert.equal(result.transforms.length, 2)
  assert(result.degraded.some(entry => entry.capability === 'draft-config-forward'))
})
