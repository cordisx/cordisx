import { describe, expect, it } from 'vitest'
import {
  nativeImageAttemptAllowed,
  nativeUnmarkedImageAttemptAllowed,
} from '../packages/cli/src/launcher/native-image-capability.js'
import type { NativeModelProviderCatalogEntry } from '../packages/cli/src/launcher/native-model-provider-catalog.js'

const entry = (support?: boolean): NativeModelProviderCatalogEntry => ({
  providerId: 'provider',
  pluginId: 'plugin',
  defaultModelId: 'model',
  models: [{
    id: 'model',
    label: 'model',
    aliases: [],
    ...(support === undefined ? {} : { supportsImageInput: support }),
  }],
})

describe('native image capability admission', () => {
  it.each([true, false, undefined])('permits a selected model with capability %s', async support => {
    expect(await nativeImageAttemptAllowed(async () => [entry(support)], { providerId: 'provider', model: 'model' }))
      .toBe(true)
  })
  it('does not use catalog availability as an image-specific gate', async () => {
    const selection = { providerId: 'provider', model: 'model' }
    expect(await nativeImageAttemptAllowed(async () => [entry(false)], selection)).toBe(true)
    expect(await nativeImageAttemptAllowed(async () => [], selection)).toBe(true)
    expect(await nativeImageAttemptAllowed(async () => [entry(), entry()], selection)).toBe(true)
    expect(
      await nativeImageAttemptAllowed(async () => {
        throw new Error('catalog unavailable')
      }, selection),
    ).toBe(true)
  })
  it('allows an explicitly selected native account model when managed catalog has no entry', async () => {
    expect(await nativeImageAttemptAllowed(async () => [], { providerId: 'openai', model: 'native' })).toBe(true)
  })
  it('binds unmarked image requests to the independently read thread and current selection', async () => {
    const read = async () => ({ id: 'thread', modelProvider: 'provider', model: 'model' })
    expect(await nativeUnmarkedImageAttemptAllowed(read, async () => [entry()], { threadId: 'thread' })).toBe(true)
    expect(await nativeUnmarkedImageAttemptAllowed(read, async () => [entry(false)], { threadId: 'thread' })).toBe(
      true,
    )
    expect(await nativeUnmarkedImageAttemptAllowed(read, async () => [entry()], { threadId: 'other' })).toBe(false)
    expect(
      await nativeUnmarkedImageAttemptAllowed(read, async () => [entry()], { threadId: 'thread', providerId: 'other' }),
    ).toBe(false)
    // The native request may specify a new model; capability is not an admission gate.
    expect(await nativeUnmarkedImageAttemptAllowed(read, async () => [entry()], { threadId: 'thread', model: 'other' }))
      .toBe(true)
  })
  it('refuses an unmarked image if the native thread selection changes during catalog lookup', async () => {
    let reads = 0
    const read = async () => ({ id: 'thread', modelProvider: 'provider', model: ++reads === 1 ? 'model' : 'other' })
    expect(await nativeUnmarkedImageAttemptAllowed(read, async () => [entry()], { threadId: 'thread' })).toBe(false)
  })
})
