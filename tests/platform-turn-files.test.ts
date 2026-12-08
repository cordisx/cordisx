import { describe, expect, it, vi } from 'vitest'
import { nativeFileInputs, permittedTaskBindingSize } from '../packages/cli/src/platform-turn-files.js'
import {
  executeServiceTaskRequest,
  parseServiceTaskRequest,
} from '../packages/cli/src/cli/service-renderer-task-operations.js'
import { dispatchProviderControl, dispatchProviderTurn } from '../packages/cli/src/providers/fleet-exact-provider.js'
import { prepareFileTurn } from '../packages/cli/src/providers/local-turn-files.js'
import { projectItem, projectTurns } from '../packages/cli/src/providers/local-turn-projection.js'
import type { ProviderConnection } from '../packages/cli/src/providers/contracts.js'

const session = { providerId: 'provider', remoteSessionId: 'session' }
const textFile = { name: 'notes.txt', mediaType: 'text/plain' as const, data: Buffer.from('测试\n').toString('base64') }
const files = {
  contract: 'cordisx.platform-turn-files/v1' as const,
  schemaVersion: 1 as const,
  expectedModelId: 'model',
  items: [textFile],
}

describe('turn files', () => {
  it('carries selected bytes and the complete identity through the service parser, including a file-only turn', () => {
    const input = { session, files, message: '' }
    expect(parseServiceTaskRequest('submit', input)).toMatchObject({
      input,
      requested: { providerId: 'provider', session },
    })
    expect(nativeFileInputs(files)).toEqual([{
      type: 'text',
      text: 'Attached text file "notes.txt"\n测试\n',
      text_elements: [],
    }])
  })
  it('rejects path and URL acquisition, invalid UTF-8, noncanonical base64, unknown fields, empty files and oversize inputs before routing', () => {
    for (
      const patch of [
        { name: '../data' },
        { name: '   ' },
        { url: 'https://example.org' },
        { data: '/w==' },
        { data: 'Zh==' },
        { data: '' },
        { data: 'AA==' },
        { mediaType: 'image/svg+xml' },
        { mediaType: 'image/jpeg' },
        { data: Buffer.alloc(131073, 65).toString('base64') },
      ]
    ) {
      const invalid = { ...files, items: [{ ...textFile, ...patch }] }
      expect(nativeFileInputs(invalid)).toBeUndefined()
      expect(() => parseServiceTaskRequest('submit', { session, message: '', files: invalid })).toThrow()
    }
    const large = { ...textFile, data: Buffer.alloc(100000, 65).toString('base64') }
    expect(nativeFileInputs({ ...files, items: [large, large] })).toBeUndefined()
    expect(() => parseServiceTaskRequest('control-turn', { session, action: 'steer', message: 'message', files }))
      .toThrow()
  })
  it('preserves files and exact active-turn identity for steering, and refuses legacy providers', async () => {
    const input = { session, action: 'steer' as const, turnId: 'active', message: '', files }
    expect(parseServiceTaskRequest('control-turn', input)).toMatchObject({ input })
    const controlTurn = vi.fn(async () => ({ ok: true as const, value: { action: 'steer' as const, session } }))
    const legacy = { controlTurn } as unknown as ProviderConnection
    expect((await dispatchProviderControl(legacy, input)).ok).toBe(false)
    expect(controlTurn).not.toHaveBeenCalled()
    const capable = { controlTurn, acceptsSteerFiles: true } as unknown as ProviderConnection
    expect((await dispatchProviderControl(capable, input)).ok).toBe(true)
    expect(controlTurn).toHaveBeenCalledExactlyOnceWith(input, undefined)
    const connection = {
      readSession: async () => ({
        ok: true as const,
        value: {
          ref: session,
          state: 'active',
          model: { modelId: 'model' },
          turns: [{ id: 'active', state: 'in-progress' }],
        },
      }),
    } as unknown as Pick<ProviderConnection, 'readSession'>
    const prepared = await prepareFileTurn(connection, session, '', files, undefined, 'active')
    expect(prepared.ok && prepared.value.input).toEqual(nativeFileInputs(files))
    expect((await prepareFileTurn(connection, session, '', files, undefined, 'wrong-turn')).ok).toBe(false)
  })
  it('service routes files only to the matching active turn, model and session scope', async () => {
    const input = { session, action: 'steer' as const, turnId: 'active', message: '', files }
    const request = parseServiceTaskRequest('control-turn', input)
    const send = vi.fn(async () => ({ ok: true, value: { action: 'steer', session, turnId: 'active' } }))
    const markEffect = vi.fn()
    const projection = {
      ref: session,
      cwd: '/workspace',
      model: { providerId: 'provider', modelId: 'model' },
      state: 'active',
      turns: [{ id: 'active', state: 'in-progress' }],
    }
    const run = async (changes: Record<string, unknown> = {}, scope = { sessions: [session] }) =>
      await executeServiceTaskRequest({
        request,
        scope,
        current: () => true,
        markEffect,
        platform: {
          acceptsSteerFiles: true,
          readTask: async () => ({ ok: true, value: { ...projection, ...changes } }),
          controlTurn: send,
        } as never,
      })
    expect(await run()).toMatchObject({ ok: true })
    expect(send).toHaveBeenCalledExactlyOnceWith(input, undefined)
    send.mockClear()
    markEffect.mockClear()
    expect(await run({ model: { providerId: 'provider', modelId: 'other' } })).toMatchObject({ ok: false })
    expect(await run({ turns: [{ id: 'other', state: 'in-progress' }] })).toMatchObject({ ok: false })
    expect(await run({}, { sessions: [{ ...session, remoteSessionId: 'other' }] })).toMatchObject({ ok: false })
    expect(send).not.toHaveBeenCalled()
    expect(markEffect).not.toHaveBeenCalled()
  })
  it('admits the largest valid file pair only for a bounded task submit envelope', () => {
    const max = {
      ...files,
      items: [131072, 65536].map(size => ({ ...textFile, data: Buffer.alloc(size, 65).toString('base64') })),
    }
    const envelope = { operation: 'submit', input: { session, message: '', files: max } }
    const payload = JSON.stringify(envelope)
    expect(permittedTaskBindingSize(payload, Buffer.byteLength(payload) + 512, 200 * 1024)).toBe(true)
    const steer = JSON.stringify({
      operation: 'control-turn',
      input: { session, action: 'steer', turnId: 't', message: '', files: max },
    })
    expect(permittedTaskBindingSize(steer, Buffer.byteLength(steer), 200 * 1024)).toBe(true)
    expect(
      permittedTaskBindingSize(
        JSON.stringify({ ...envelope, operation: 'read' }),
        Buffer.byteLength(payload),
        200 * 1024,
      ),
    ).toBe(false)
    expect(permittedTaskBindingSize(payload, 513 * 1024, 200 * 1024)).toBe(false)
  })
  it('preserves ordinary sends and rejects without dispatch on legacy providers', async () => {
    const provider = { submitTurn: vi.fn(async () => ({ ok: true })) } as unknown as ProviderConnection
    const result = await dispatchProviderTurn(provider, { session, message: 'message', files })
    expect(result.ok).toBe(false)
    expect(provider.submitTurn).not.toHaveBeenCalled()
    await dispatchProviderTurn(provider, { session, message: 'message' })
    expect(provider.submitTurn).toHaveBeenCalledTimes(1)
  })
  it('projects only a bounded runtime-echoed clientId from user history', () => {
    const association = { contract: 'cordisx.platform-history-input-association/v1', schemaVersion: 1, inputId: 'op-1' }
    expect(projectItem({ type: 'userMessage', id: 'item-1', clientId: 'op-1', content: [] }, 0))
      .toMatchObject({ inputAssociation: association })
    for (const clientId of [undefined, '', 'bad\nvalue', 'x'.repeat(161), 1]) {
      expect(projectItem({ type: 'userMessage', id: 'item-1', clientId, content: [] }, 0))
        .not.toHaveProperty('inputAssociation')
    }
    expect(projectItem({ type: 'agentMessage', id: 'item-1', clientId: 'op-1' }, 0))
      .not.toHaveProperty('inputAssociation')
  })
  it('projects native error and compaction separately without exposing provider error bodies or attachment paths', () => {
    const [turn] = projectTurns([{
      id: 't',
      status: 'failed',
      error: { message: 'private provider payload' },
      items: [
        { type: 'contextCompaction', id: 'turn-error' },
        { type: 'commandExecution', id: 'cmd', status: 'failed', exitCode: 7 },
        { type: 'userMessage', id: 'u', content: [{ type: 'localImage', path: '/private/image' }] },
      ],
    }])
    expect(turn.items.map(item => item.activity?.kind)).toEqual(['compaction', 'tool', undefined, 'error'])
    expect(turn.items[1]?.activity).toMatchObject({ state: 'failed', exitCode: 7 })
    expect(new Set(turn.items.map(item => item.id)).size).toBe(4)
    expect(turn.items[2]?.attachmentSummary).toEqual({ images: 1 })
    expect(JSON.stringify(turn.items)).not.toMatch(/private/)
  })
})
