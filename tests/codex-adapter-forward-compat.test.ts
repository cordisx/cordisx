import { JSDOM } from 'jsdom'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { bundle } from '../packages/codex-adapter/src/index.js'
import { type AdapterCandidate, selectAdapterModules } from '../packages/cli/src/launcher/codex-adapter/selection.js'
import { locateNativeModelProviderMountSeat } from '../packages/cli/src/renderer/adapter/native-model-provider-seat.js'
import { composer } from './fixtures/native-model-provider-composer.js'
import { resources } from './fixtures/native-submission-structure.js'

const candidate = (identity = 'builtin:test'): AdapterCandidate => ({ identity, bundle })

describe('codex-adapter forward-compatibility & fail-open resilience', () => {
  it('accepts arbitrary future fields in lazy wire request replacements without allowlist edits', async () => {
    const scripts = resources()
    scripts[1]!.source = scripts[1]!.source.replace(
      'let wire=normalizeWire(prepared.request,manager.requestClient.getAppServerVersion());',
      'let makeWire=()=>{let e=prepared.request;'
        + 'e={...e,newFutureField:futureValue,anotherPatch:{...futurePatch,version:2},extraFlag:true};'
        + 'e={...e,responsesapiClientMetadata:{...e.responsesapiClientMetadata,x_client_build:"27.01"}};'
        + 'return normalizeWire(e,manager.requestClient.getAppServerVersion());};',
    ).replace("manager.sendRequest('turn/start',wire)", "manager.sendRequest('turn/start',makeWire())")

    const selection = selectAdapterModules([candidate()], {
      appVersion: '27.0101.00001',
      buildNumber: '99999',
      resources: scripts,
    })
    expect(selection.modules.map(m => m.id)).toContain('submission')
    expect(selection.degraded).toBeUndefined()

    const world: Record<string, any> = {
      futureValue: 'ok',
      futurePatch: { trace: 'abc' },
      normalizeWire: (request: any) => ({ ...request, config: { native: true } }),
      updateModel: vi.fn(),
      createNativeThread: async () => ({ conversationResponse: { model: 'native-model' } }),
      __cordisxNativeSubmissionActivate: vi.fn(),
    }
    for (const transform of selection.transforms) {
      const original = scripts.find(script => script.url === transform.url)!.source
      runInNewContext(transform.transform(original).source, world)
    }
    const token = 'synthetic-operation-token-future'
    const sent = await world.dispatch({
      manager: {
        getConversation: () => ({}),
        requestClient: { getAppServerVersion: () => '27.0' },
        sendRequest: async (_method: string, request: unknown) => request,
      },
      operation: {
        request: {
          input: 'hello',
          config: { 'cordisx.operation_token': token },
          responsesapiClientMetadata: { 'cordisx.operation_token': token },
        },
      },
    })
    expect(sent.newFutureField).toBe('ok')
    expect(sent.anotherPatch).toEqual({ trace: 'abc', version: 2 })
    expect(sent.extraFlag).toBe(true)
    expect(sent.config['cordisx.operation_token']).toBe(token)
    expect(sent.responsesapiClientMetadata).toEqual({
      'cordisx.operation_token': token,
      x_client_build: '27.01',
    })
  })

  it('degrades only side-chat when future side-chat gate expression is unrecognized, keeping submission ready', () => {
    const scripts = [
      ...resources(),
      {
        url: 'app://-/assets/side-chat-future.js',
        source: `async function create(user,version){
          const attached = user && !supports('persistentSideChats', version);
          return fork({sourceConversationId:'p',...attached?{attachToSource:!0}:{ephemeral:!0},developerInstructions:'x',sideConversation:!0,sideConversationParentNavigationPath:'r'});
        }`,
      },
    ]
    const selection = selectAdapterModules([candidate()], {
      appVersion: '27.0101.00001',
      buildNumber: '99999',
      resources: scripts,
    })
    expect(selection.modules.map(m => m.id)).toContain('submission')
    expect(selection.transforms.length).toBeGreaterThanOrEqual(2)
    expect(selection.degraded).toContainEqual(
      expect.objectContaining({
        capability: 'side-chat',
        module: 'submission',
        url: 'app://-/assets/side-chat-future.js',
      }),
    )
  })

  it('keeps submission active and passes through native sends/resumes when optional carriers or modules break', async () => {
    const resumeCallback =
      `globalThis.resume=()=>{const thread='t-native';return thread!=null&&ready(thread)&&nativeResume(scope,scope.get(hostKey,thread),thread,{collaborationMode:mode,turnTrigger:'resume_interrupted_task',futureOption:1}).catch(e=>failure(e)).finally(()=>cleanup())};`
    const scripts = [
      ...resources(),
      // Valid interrupted-resume callback with an extra option key, WITHOUT its RPC carrier (simulating carrier drift)
      { url: 'app://-/assets/resume-only.js', source: resumeCallback },
      // Broken optional tasks & account scripts (neither matches valid structure)
      { url: 'app://-/assets/broken-task.js', source: 'export const brokenTask = "create_thread";' },
      { url: 'app://-/assets/broken-account.js', source: 'export const brokenAccount = "readAccountInfo";' },
    ]
    const selection = selectAdapterModules([candidate()], {
      appVersion: '27.0101.00001',
      buildNumber: '99999',
      resources: scripts,
    })
    // Core submission remains selected even though tasks and account failed!
    expect(selection.modules.map(m => m.id)).toContain('submission')
    expect(selection.rejected.map(r => r.id)).toEqual(expect.arrayContaining(['tasks', 'account']))

    // Native resume passes through cleanly without throwing even though the RPC carrier never ran!
    const resumeTransform = selection.transforms.find(t => t.url === 'app://-/assets/resume-only.js')!
    expect(resumeTransform).toBeDefined()
    const send = vi.fn(async (...args: unknown[]) => args)
    const failure = vi.fn()
    const cleanup = vi.fn()
    const warn = vi.fn()
    const world: Record<string, any> = {
      console: { warn },
      scope: { get: () => 'local' },
      hostKey: {},
      ready: () => true,
      mode: { mode: 'default' },
      nativeResume: send,
      failure,
      cleanup,
      __cordisxNativeResumeInterrupted: vi.fn(async () => ({ allow: true })),
    }
    runInNewContext(resumeTransform.transform(resumeCallback).source, world)
    await world.resume()
    expect(send).toHaveBeenCalledOnce()
    expect(failure).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledOnce()
  })

  it('locates the model provider mount seat via loose semantic fallback when trigger data-* attributes are renamed', () => {
    const dom = new JSDOM('<!doctype html><body></body>')
    const { trigger } = composer(dom.window.document)
    // Simulate a future Codex Desktop release renaming both known data-* trigger attributes.
    delete trigger.dataset.codexIntelligenceTrigger
    delete trigger.dataset.composerNavigationTarget
    delete trigger.dataset.selectedReasoningEffort
    trigger.dataset.futureModelPickerTrigger = 'true'
    try {
      const seat = locateNativeModelProviderMountSeat(dom.window.document)
      expect(seat?.trigger).toBe(trigger)
    } finally {
      dom.window.close()
    }
  })
})
