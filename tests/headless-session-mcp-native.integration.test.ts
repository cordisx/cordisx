import { createServer, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { startHeadlessCodexBackend } from '../packages/cli/src/launcher/headless-codex-backend.js'
import { startNativeAgentModelsServer } from '../packages/cli/src/launcher/native-agent-models.js'
import { callerThreadId, callerTurnId } from '../packages/cli/src/launcher/agent-bridge-context.js'

const executable = process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE

it.skipIf(!executable)('exposes scoped session MCP to an existing native thread after a headless restart', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-native-session-mcp-'))
  const codexHome = path.join(root, 'codex'), work = path.join(root, 'project')
  const received: { operation: unknown; metadata: unknown }[] = []
  let requests = 0, observedTool = '', namespace = '', toolNames: string[] = [], observedSpec: unknown
  const emit = (response: ServerResponse, value: Record<string, unknown>) => {
    response.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`)
  }
  const model = createServer(async (request, response) => {
    if (request.method !== 'POST') return void response.end('{"data":[{"id":"fixture-model"}]}')
    let body = ''
    for await (const chunk of request) body += chunk
    const payload = JSON.parse(body) as { tools?: { name?: string; tools?: { name?: string }[] }[] }
    requests++
    const item = requests === 2
      ? (() => {
        toolNames = payload.tools?.map(tool => String(tool.name)) ?? []
        const server = payload.tools?.find(tool =>
          /^mcp__cordisx_(?:session|channel)_[a-f0-9]{16}$/u.test(tool.name ?? '')
        )
        observedSpec = server
        namespace = server?.name ?? ''
        observedTool = server?.tools
          ?.find(tool => tool.name === 'session_list')?.name ?? ''
        return {
          type: 'function_call',
          id: 'call-item',
          call_id: 'fixture-call',
          name: observedTool,
          namespace,
          arguments: '{"runtime":"codex"}',
          status: 'completed',
        }
      })()
      : {
        id: `message-${requests}`,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'SYNTHETIC_FINAL', annotations: [] }],
      }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    emit(response, {
      type: 'response.created',
      response: { id: `response-${requests}`, status: 'in_progress', output: [] },
    })
    emit(response, { type: 'response.output_item.done', output_index: 0, item })
    emit(response, {
      type: 'response.completed',
      response: {
        id: `response-${requests}`,
        object: 'response',
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: 10,
          output_tokens: 2,
          total_tokens: 12,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    })
    response.end()
  })
  const mcp = await startNativeAgentModelsServer()
  mcp.bindHandler(async (operation, _args, metadata) => {
    received.push({ operation, metadata })
    return { status: 'observed', data: [] }
  })
  let backend: Awaited<ReturnType<typeof startHeadlessCodexBackend>> | undefined
  try {
    await mkdir(codexHome)
    await mkdir(work)
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
    const address = model.address()
    if (!address || typeof address === 'string') throw new Error('MOCK_ADDRESS_UNAVAILABLE')
    await writeFile(
      path.join(codexHome, 'config.toml'),
      `model_provider="fixture"\nmodel="fixture-model"\napproval_policy="never"\nsandbox_mode="read-only"\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:${address.port}/v1"\nenv_key="FIXTURE_KEY"\nwire_api="responses"\n`,
      { mode: 0o600 },
    )
    const base = {
      codexExecutable: executable!,
      codexHome,
      home: root,
      environment: {
        PATH: process.env.PATH,
        HOME: root,
        FIXTURE_KEY: 'synthetic',
        NO_PROXY: '127.0.0.1,localhost',
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
        CORDISX_HEADLESS_PROVIDER_ID: 'fixture',
        CORDISX_HEADLESS_MODEL_ID: 'fixture-model',
      },
      onRequest: () => ({ decision: 'decline' }),
    }
    backend = await startHeadlessCodexBackend(base)
    const created = await backend.nativeRequest('thread/start', {
      cwd: work,
      modelProvider: 'fixture',
      model: 'fixture-model',
      approvalPolicy: 'never',
      sandbox: 'read-only',
    }) as { thread: { id: string } }
    await backend.nativeRequest('turn/start', {
      threadId: created.thread.id,
      input: [{ type: 'text', text: 'First synthetic turn.', text_elements: [] }],
    })
    await vi.waitFor(() => expect(requests).toBe(1), { timeout: 20_000 })
    await vi.waitFor(async () => {
      const read = await backend!.nativeRequest('thread/read', {
        threadId: created.thread.id,
        includeTurns: false,
      }) as {
        thread: { status: { type: string } }
      }
      expect(read.thread.status.type).toBe('idle')
    }, { timeout: 20_000 })
    await backend.close()
    backend = await startHeadlessCodexBackend({ ...base, channelSessionMcpBinding: mcp.bindingPath })
    await backend.nativeRequest('thread/resume', { threadId: created.thread.id, excludeTurns: true })
    const turn = await backend.nativeRequest('turn/start', {
      threadId: created.thread.id,
      input: [{ type: 'text', text: 'Use the session listing tool.', text_elements: [] }],
    }) as { turn: { id: string } }
    await vi.waitFor(() => expect(requests).toBeGreaterThanOrEqual(2), { timeout: 20_000 })
    if (!observedTool) throw new Error(`Session MCP tool unavailable: ${JSON.stringify({ toolNames, observedSpec })}`)
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 20_000 })
    expect(received[0]?.operation).toBe('unified-session:list')
    expect(callerThreadId(received[0]?.metadata)).toBe(created.thread.id)
    expect(callerTurnId(received[0]?.metadata)).toBe(turn.turn.id)
  } finally {
    await backend?.close()
    await mcp.close()
    model.closeAllConnections()
    await new Promise<void>(resolve => model.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)
