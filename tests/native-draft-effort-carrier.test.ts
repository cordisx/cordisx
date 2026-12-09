import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { nativeSubmissionTransformsForApp } from '../packages/cli/src/launcher/native-submission-composition.js'
import { resources } from './fixtures/native-submission-structure.js'

describe('new native draft reasoning fields', () => {
  function runtime() {
    const source = resources()
    source[0]!.source = source[0]!.source.replace(
      "return {configOverrides:{safe:'retained'},requiresThreadReferences:false,input:prompt,serviceTier:serviceTier};",
      "return {configOverrides:{safe:'retained'},requiresThreadReferences:false,input:prompt,serviceTier:serviceTier,reasoningEffort:'low',collaborationMode:context.nativeMode};",
    )
    const transforms = nativeSubmissionTransformsForApp('unknown-version', 'unknown-build', source)
    const sandbox: Record<string, any> = {}
    transforms.forEach((transform, i) => runInNewContext(transform.transform(source[i]!.source).source, sandbox))
    return sandbox
  }

  it('writes the exact token-bound effort into draft, mode and config without mutating the original mode', async () => {
    const sandbox = runtime()
    const nativeMode = { mode: 'default', settings: { model: 'model', reasoning_effort: 'low', unrelated: true } }
    const result = await sandbox.draft({
      context: { __cordisxOperationToken: 'synthetic-operation-token', __cordisxReasoningEffort: 'high', nativeMode },
      prompt: 'synthetic',
      serviceTier: null,
    })
    expect(result.reasoningEffort).toBe('high')
    expect(result.collaborationMode.settings).toEqual({ model: 'model', reasoning_effort: 'high', unrelated: true })
    expect(result.configOverrides.model_reasoning_effort).toBe('high')
    expect(nativeMode.settings.reasoning_effort).toBe('low')
  })

  it.each([
    { __cordisxReasoningEffort: 'high' },
    { __cordisxOperationToken: 'short', __cordisxReasoningEffort: 'high' },
    { __cordisxOperationToken: 'synthetic-operation-token', __cordisxReasoningEffort: 'unsupported' },
  ])('keeps native draft and mode unchanged without a valid admitted effort: %j', context => {
    const sandbox = runtime()
    const nativeMode = { mode: 'default', settings: { model: 'model', reasoning_effort: 'low' } }
    return sandbox.draft({ context: { ...context, nativeMode }, prompt: 'synthetic', serviceTier: null }).then(
      (result: any) => {
        expect(result.reasoningEffort).toBe('low')
        expect(result.collaborationMode).toBe(nativeMode)
        expect(result.configOverrides).not.toHaveProperty('model_reasoning_effort')
      },
    )
  })

  it('does not invent a collaboration mode when native draft has none', async () => {
    const result = await runtime().draft({
      context: {
        __cordisxOperationToken: 'synthetic-operation-token',
        __cordisxReasoningEffort: 'high',
        nativeMode: null,
      },
      prompt: 'synthetic',
      serviceTier: null,
    })
    expect(result.reasoningEffort).toBe('high')
    expect(result.collaborationMode).toBeNull()
  })
})
