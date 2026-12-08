import { describe, expect, it, vi } from 'vitest'
import type { ProviderConnection } from '../packages/cli/src/providers/contracts.js'
import type { CodexAppServerRpc } from '../packages/cli/src/providers/codex-app-server.js'
import { LocalCodexProviderAdapter } from '../packages/cli/src/providers/local-codex-adapter.js'
import { prepareFileTurn } from '../packages/cli/src/providers/local-turn-files.js'

const session = { providerId: 'local', remoteSessionId: 'session' }
const png =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGP4qJZAU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULACU23EzyKFLPAAAAAElFTkSuQmCC'
const files = {
  contract: 'cordisx.platform-turn-files/v1',
  schemaVersion: 1,
  expectedModelId: 'selected',
  items: [{ name: 'synthetic.png', mediaType: 'image/png', data: png }],
} as const

describe('Codex platform image submission', () => {
  it('publishes the image attempt transport separately from model capability', async () => {
    const rpc: CodexAppServerRpc = {
      generation: 'synthetic',
      async request<Result>(): Promise<Result> {
        return {
          data: [
            { model: 'unknown' },
            { model: 'text-only', inputModalities: ['text'] },
            { model: 'image', inputModalities: ['text', 'image'] },
          ],
        } as Result
      },
      async close() {},
    }
    const adapter = new LocalCodexProviderAdapter({
      id: 'local',
      kind: 'local-codex',
      displayName: 'Synthetic',
      codexExecutable: 'codex',
      codexHome: '/synthetic-never-read',
      enabled: true,
      timeoutMs: 1000,
    }, rpc)
    const result = await adapter.listModels()
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const byName = new Map(result.value.map(item => [item.ref.modelId, item.features]))
    for (const name of ['unknown', 'text-only', 'image']) {
      expect(byName.get(name)).toContain('turn-input-images-attempt/v1')
    }
    expect(byName.get('unknown')).not.toContain('turn-input-images/v1')
    expect(byName.get('text-only')).toContain('turn-input-images-unsupported/v1')
    expect(byName.get('text-only')).not.toContain('turn-input-images/v1')
    expect(byName.get('image')).toContain('turn-input-images/v1')
  })

  it.each([undefined, false, true])(
    'preserves the actual image regardless of model capability %s',
    async capability => {
      const listModels = vi.fn(async () => ({
        ok: true,
        value: [{
          features: capability === undefined
            ? []
            : capability
            ? ['turn-input-images/v1']
            : ['turn-input-images-unsupported/v1'],
        }],
      }))
      const readSession = vi.fn(async () => ({
        ok: true,
        value: { ref: session, state: 'active', model: { modelId: 'selected' }, turns: [] },
      }))
      const connection = { listModels, readSession } as unknown as Pick<ProviderConnection, 'readSession'>
      const result = await prepareFileTurn(connection, session, 'synthetic text', files, undefined)
      expect(result).toEqual({
        ok: true,
        value: {
          model: 'selected',
          input: [
            { type: 'text', text: 'synthetic text', text_elements: [] },
            { type: 'image', url: `data:image/png;base64,${png}` },
          ],
        },
      })
      expect(listModels).not.toHaveBeenCalled()
    },
  )

  it('still rejects a changed target model and corrupt image before submission', async () => {
    const connection = {
      readSession: async () => ({
        ok: true,
        value: { ref: session, state: 'active', model: { modelId: 'other' }, turns: [] },
      }),
    } as unknown as Pick<ProviderConnection, 'readSession'>
    expect((await prepareFileTurn(connection, session, '', files, undefined)).ok).toBe(false)
    const matching = {
      readSession: async () => ({
        ok: true,
        value: { ref: session, state: 'active', model: { modelId: 'selected' }, turns: [] },
      }),
    } as unknown as Pick<ProviderConnection, 'readSession'>
    const bytes = Buffer.from(png, 'base64')
    const idat = bytes.indexOf('IDAT') - 4
    bytes[idat + 8 + bytes.readUInt32BE(idat)]! ^= 255
    const damaged = { ...files, items: [{ ...files.items[0], data: bytes.toString('base64') }] }
    expect(await prepareFileTurn(matching, session, '', damaged, undefined)).toMatchObject({
      ok: false,
      error: { code: 'invalid-request', message: 'The selected image could not be decoded' },
    })
  })
})
