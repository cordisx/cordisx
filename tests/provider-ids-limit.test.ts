import { describe, expect, it } from 'vitest'
import { parseServiceTaskRequest } from '../packages/cli/src/cli/service-renderer-task-operations.js'
import { MAX_PLATFORM_PROVIDER_IDS, validProviderIds } from '../packages/cli/src/renderer/platform/platform-manifest.js'

describe('platform providerIds limit', () => {
  it('accepts 40+ local/mesh providerIds up to MAX_PLATFORM_PROVIDER_IDS', () => {
    expect(MAX_PLATFORM_PROVIDER_IDS).toBe(256)
    const localForty = Array.from({ length: 40 }, (_, i) => `provider-${i}`)
    expect(validProviderIds(localForty)).toBe(true)
    const parsedList = parseServiceTaskRequest('list', { providerIds: localForty, limit: 30 })
    expect(parsedList.kind).toBe('list')
    const parsedModels = parseServiceTaskRequest('models', { providerIds: localForty })
    expect(parsedModels.kind).toBe('models')

    const atLimit = Array.from({ length: MAX_PLATFORM_PROVIDER_IDS }, (_, i) => `mesh:node_a:p-${i}`)
    expect(validProviderIds(atLimit)).toBe(true)
    expect(parseServiceTaskRequest('list', { providerIds: atLimit }).kind).toBe('list')
    expect(parseServiceTaskRequest('models', { providerIds: atLimit }).kind).toBe('models')
  })

  it('rejects more than MAX_PLATFORM_PROVIDER_IDS, duplicates, and invalid ids', () => {
    const overLimit = Array.from({ length: MAX_PLATFORM_PROVIDER_IDS + 1 }, (_, i) => `p-${i}`)
    expect(validProviderIds(overLimit)).toBe(false)
    expect(() => parseServiceTaskRequest('list', { providerIds: overLimit })).toThrow('renderer-tasks-unavailable')
    expect(() => parseServiceTaskRequest('models', { providerIds: overLimit })).toThrow('renderer-tasks-unavailable')

    expect(validProviderIds(['openai', 'openai'])).toBe(false)
    expect(() => parseServiceTaskRequest('list', { providerIds: ['openai', 'openai'] })).toThrow(
      'renderer-tasks-unavailable',
    )
    expect(() => parseServiceTaskRequest('list', { providerIds: ['bad id!'] })).toThrow('renderer-tasks-unavailable')
  })
})
