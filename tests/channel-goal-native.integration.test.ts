import { createServer, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { startHeadlessCodexBackend } from '../packages/cli/src/launcher/headless-codex-backend.js'
import { activeChannelGoalTurn } from '../packages/cli/src/launcher/channel-native-goal-turn.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { parseChannelConversationPolicy } from '../packages/cli/src/launcher/channel-conversation-policy.js'
import { steerChannelGoalQueued, steerChannelQueued } from '../packages/cli/src/launcher/channel-conversation-steer.js'

const executable = process.env.CORDISX_STEER_NATIVE_TEST_EXECUTABLE
it.skipIf(!executable)('steers two inputs into a real native goal continuation using an isolated model', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-goal-native-'))
  const home = path.join(root, 'codex')
  const responses: ServerResponse[] = []
  const bodies: string[] = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return void res.end('{"data":[{"id":"fixture-model"}]}')
    let body = ''
    for await (const chunk of req) body += chunk
    bodies.push(body)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `event: response.created\ndata: ${
        JSON.stringify({
          type: 'response.created',
          response: { id: `r${responses.length}`, status: 'in_progress', output: [] },
        })
      }\n\n`,
    )
    responses.push(res)
  })
  let backend: Awaited<ReturnType<typeof startHeadlessCodexBackend>> | undefined
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('NO_ADDRESS')
    await mkdir(home)
    await writeFile(
      path.join(home, 'config.toml'),
      `model_provider="fixture"\nmodel="fixture-model"\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:${address.port}/v1"\nenv_key="FIXTURE_KEY"\nwire_api="responses"\n`,
    )
    backend = await startHeadlessCodexBackend({
      codexExecutable: executable!,
      codexHome: home,
      home: root,
      environment: {
        PATH: process.env.PATH,
        HOME: root,
        FIXTURE_KEY: 'synthetic',
        NO_PROXY: '127.0.0.1,localhost',
        CORDISX_HEADLESS_PROVIDER_ID: 'fixture',
        CORDISX_HEADLESS_MODEL_ID: 'fixture-model',
      },
      onRequest: () => ({ decision: 'decline' }),
    })
    const created = await backend.nativeRequest('thread/start', {
      cwd: root,
      modelProvider: 'fixture',
      model: 'fixture-model',
      approvalPolicy: 'never',
      sandbox: 'read-only',
    }) as { thread: { id: string } }
    const threadId = created.thread.id
    const started = await backend.nativeRequest('turn/start', {
      threadId,
      input: [{ type: 'text', text: 'Synthetic test', text_elements: [] }],
    }) as { turn: { id: string } }
    await vi.waitFor(() => expect(responses).toHaveLength(1), { timeout: 10_000 })
    await backend.nativeRequest('thread/goal/set', {
      threadId,
      objective: 'Complete the synthetic test',
      status: 'active',
      origin: 'user',
    })
    const item = {
      id: 'm1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'Continuing.', annotations: [] }],
    }
    for (
      const event of [
        { type: 'response.output_item.done', output_index: 0, item },
        {
          type: 'response.completed',
          response: {
            id: 'r0',
            object: 'response',
            status: 'completed',
            output: [item],
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              total_tokens: 2,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            },
          },
        },
      ]
    ) responses[0]!.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    responses[0]!.end()
    await vi.waitFor(() => expect(responses.length).toBeGreaterThanOrEqual(2), { timeout: 20_000 })
    const nativeRequest = (method: never, params: never) => backend!.nativeRequest(method, params)
    await vi.waitFor(async () => {
      expect(await activeChannelGoalTurn({ codexHome: home, nativeRequest } as never, threadId, started.turn.id))
        .toBeTruthy()
    }, { timeout: 10_000 })
    const account = { adapterId: 'feishu', accountId: 'fixture', tenantId: 'fixture' }
    const channel = { ...account, conversationId: 'chat', kind: 'group', threadId: 'chat', semantics: 'conversation' }
    const message = (id: string) => ({
      contract: 'cordisx.channel-user-input/v1',
      schemaVersion: 1,
      role: 'user',
      receivedAt: new Date().toISOString(),
      content: [{ type: 'text', text: `SYNTHETIC_GOAL_${id}` }],
      source: {
        kind: 'channel',
        event: {
          ...channel,
          ...(id === 'first' ? { threadId: 'quoted', semantics: 'reply-chain' } : {}),
          ...(id === 'second' ? { threadId: 'topic', semantics: 'topic' } : {}),
          eventId: id,
          messageId: id,
          actor: { ...account, userId: 'alice' },
        },
      },
    })
    const store = await ChannelConversationStore.open(path.join(root, 'channel.json'))
    await store.mutate(state => {
      state.policy = parseChannelConversationPolicy({ enabled: true })
      state.bindings.binding = {
        id: 'binding',
        channel,
        mode: 'deliver',
        state: 'active',
        sessionId: threadId,
      } as never
      for (const [index, id] of ['prior', 'first', 'second'].entries()) {
        state.inputs[id] = {
          recordId: id,
          input: message(id),
          sequence: index + 1,
          persisted: true,
          accepted: true,
          routed: true,
          mentionedBot: true,
        } as never
        state.jobs[id] = {
          id,
          recordId: id,
          bindingId: 'binding',
          sessionId: threadId,
          autoCreate: false,
          state: id === 'prior' ? 'completed' : 'queued',
          ...(id === 'prior' ? { turnId: started.turn.id } : {}),
        }
      }
    })
    const native = new ChannelNativeSessions(
      { codexHome: home, cwd: root, bridge: () => undefined, nativeRequest } as never,
    )
    const owner = {
      store,
      access: () => undefined,
      signal: new AbortController().signal,
      claims: new Set<string>(),
      ready: () => true,
    }
    const before = store.snapshot()
    expect(await steerChannelGoalQueued(owner, before.jobs.first!, before.inputs.first!, native)).toBe(true)
    const middle = store.snapshot()
    expect(middle.jobs.first?.state).toBe('running')
    await steerChannelQueued(owner, middle.jobs.second!, middle.inputs.second!, native)
    const after = store.snapshot()
    expect(after.jobs.second?.state).toBe('running')
    expect(after.jobs.first?.turnId).toBe(after.jobs.second?.turnId)
    const tool = {
      type: 'function_call',
      id: 'tool-1',
      call_id: 'tool-1',
      name: 'exec_command',
      arguments: '{"cmd":"pwd"}',
      status: 'completed',
    }
    for (
      const event of [
        { type: 'response.output_item.done', output_index: 0, item: tool },
        {
          type: 'response.completed',
          response: {
            id: 'r1',
            object: 'response',
            status: 'completed',
            output: [tool],
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              total_tokens: 2,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            },
          },
        },
      ]
    ) responses[1]!.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    responses[1]!.end()
    await vi.waitFor(() => expect(bodies.length).toBeGreaterThanOrEqual(3), { timeout: 10_000 })
    expect(bodies[2]!.includes('SYNTHETIC_GOAL_first')).toBe(true)
    const secondTool = { ...tool, id: 'tool-2', call_id: 'tool-2' }
    for (
      const event of [
        { type: 'response.output_item.done', output_index: 0, item: secondTool },
        {
          type: 'response.completed',
          response: {
            id: 'r2',
            object: 'response',
            status: 'completed',
            output: [secondTool],
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              total_tokens: 2,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            },
          },
        },
      ]
    ) responses[2]!.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    responses[2]!.end()
    await vi.waitFor(() => expect(bodies.length).toBeGreaterThanOrEqual(4), { timeout: 10_000 })
    expect(bodies[3]!.includes('SYNTHETIC_GOAL_second')).toBe(true)
  } finally {
    for (const response of responses) response.destroy()
    await backend?.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}, 40_000)
