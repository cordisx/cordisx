import { createServer } from 'node:http'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { diagnosticRef, withDiagnostics } from '../packages/cli/src/diagnostics/context.js'
import { readThreadSendJournal, SendJournal } from '../packages/cli/src/diagnostics/send-journal.js'
import { startNativeAgentModelsServer } from '../packages/cli/src/launcher/native-agent-models.js'
import {
  nativeReadThreadProvider,
  nativeRemoteUnmarkedGuard,
} from '../packages/cli/src/launcher/native-remote-provider-source.js'
import { SessionEventLog } from '../packages/cli/src/launcher/session-event-log.js'
import { sessionNativeAuthority } from '../packages/cli/src/launcher/session-native-operations.js'
import { SessionOperationStore } from '../packages/cli/src/launcher/session-operation-store.js'
import { bindDelegatedProviderStamp } from '../packages/cli/src/launcher/native-delegated-binding.js'
import { messageServiceFixture } from './fixtures/native-message-service.js'
import { harness } from './fixtures/native-intermediary-harness.js'

const executable = process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE
type Row = Record<string, any>

// Self-contained synthetic PNG: the delegated request does not read a caller-supplied file path.
const imageUrl =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGP4qJZAU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULACU23EzyKFLPAAAAAElFTkSuQmCC'

/** Real native processes, credential owner, MCP and RPC. Responses, desktop action and rendered selection are fixtures. */
it.skipIf(!executable).each(
  [
    ['default', 'send_message'],
    ['default', 'session_send'],
    ['desktop', 'send_message'],
    ['desktop', 'session_send'],
    ['agent', 'send_message'],
    ['changed', 'session_send'],
  ] as const,
)('%s admission for %s retains exact target delivery and replay semantics', async (approval, toolName) => {
  const includeImage = toolName === 'session_send' && approval !== 'default'
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-native-delegate-'))
  const home = path.join(root, 'codex')
  const directory = path.join(root, 'diagnostics')
  const journal = new SendJournal({ directory, version: 'fixture', launchId: 'fixture' })
  const mcp = await startNativeAgentModelsServer()
  const responses: Record<string, Row> = {}
  const issued = new Set<string>(), discovery = new Set<string>()
  const selectedOperations = new Map<string, string>()
  let serial = 0, destination = '', remoteOnly = '', deliveredImages = 0
  let releaseHeldTurn: (() => void) | undefined
  const model = createServer(async (req, res) => {
    if (req.method !== 'POST') return void res.end('{"data":[{"id":"fixture-model"}]}')
    let body = ''
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body) as Row
    const messages = request.input as Row[]
    const latest = messages.filter(m => m.role === 'user').at(-1)
    if (
      Array.isArray(latest?.content)
      && latest.content.some((part: Row) =>
        ['HOLD_DIRECT_STEER', 'DIRECT_STEER_SYNTHETIC', 'DIRECT_STABLE_SYNTHETIC'].includes(part.text)
      )
    ) {
      const heldId = 'held-' + ++serial
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        'event: response.created\ndata: ' + JSON.stringify({
          type: 'response.created',
          response: { id: heldId, status: 'in_progress', output: [] },
        }) + '\n\n',
      )
      releaseHeldTurn = () => {
        res.write(
          'event: response.completed\ndata: ' + JSON.stringify({
            type: 'response.completed',
            response: {
              id: heldId,
              object: 'response',
              status: 'completed',
              output: [],
              usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
            },
          }) + '\n\n',
        )
        res.end()
      }
      return
    }
    if (
      Array.isArray(latest?.content)
      && latest.content.some((part: Row) => part.type === 'input_text' && part.text === 'TARGET_SYNTHETIC_MARKER')
      && latest.content.some((part: Row) => part.type === 'input_image' && part.image_url === imageUrl)
    ) deliveredImages++
    const marker = JSON.stringify(latest).match(
      /PROBE_(FIRST|REPEAT|REMOTE(?:_REPEAT)?|PRECHECK)/u,
    )
      ?.[0]
    const id = 'reply-' + ++serial
    let item: Row = {
      id,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'SYNTHETIC_DONE', annotations: [] }],
    }
    const last = messages.at(-1)
    if (last?.type === 'function_call_output') {
      const output = typeof last.output === 'string' ? last.output : last.output?.at(-1)?.text
      if (typeof output === 'string') {
        try {
          responses[String(last.call_id)] = JSON.parse(output)
        } catch { /* some versions wrap tool content */ }
      }
    }
    if (marker && !issued.has(marker)) {
      const server = (request.tools as Row[]).find(tool => tool.name === 'mcp__cordisx_models')
      if (!server?.tools?.some((tool: Row) => tool.name === toolName)) {
        res.writeHead(422)
        res.end()
        return
      }
      const lookupId = 'ROUTE_' + marker
      const operationId = marker.startsWith('PROBE_REMOTE') ? 'remote-operation' : 'one-operation'
      // Replaying a recorded operation uses the original tool and ID. Only an initial selection queries routing.
      const previous = marker === 'PROBE_PRECHECK' ? undefined : selectedOperations.get(operationId)
      if (!previous && !discovery.has(marker)) {
        discovery.add(marker)
        item = {
          type: 'function_call',
          id: id + '-route',
          call_id: lookupId,
          name: 'codex_capabilities',
          namespace: server.name,
          arguments: JSON.stringify({ sessionId: destination }),
          status: 'completed',
        }
      } else {
        const route = responses[lookupId]?.capabilities?.messageSend
        const visible = route?.registeredTools?.filter((name: string) => server.tools.some((v: Row) => v.name === name))
        let selected = previous
        if (!selected && route?.automaticFallback === false && route.target?.sessionId === destination) {
          const target = route.target
          if (target.state === 'ordinary' || target.state === 'exact-native-decision' && marker !== 'PROBE_PRECHECK') {
            const preferred = target.preferredTool ?? target.conditionalTool
            const plainText = target.plainTextTool ?? target.conditionalPlainTextTool
            selected = visible?.includes(preferred) ? preferred : visible?.includes(plainText) ? plainText : undefined
          }
        }
        if (selected && marker !== 'PROBE_PRECHECK') {
          selectedOperations.set(operationId, selected)
          issued.add(marker)
          const args = selected === 'send_message'
            ? { app: 'codex', sessionId: destination, operationId, prompt: 'TARGET_SYNTHETIC_MARKER' }
            : {
              runtime: 'codex',
              sessionId: destination,
              operationId,
              mode: 'start',
              params: {
                ...(includeImage ? { model: 'fixture-model' } : {}),
                input: [
                  { type: 'text', text: 'TARGET_SYNTHETIC_MARKER', text_elements: [] },
                  ...(includeImage ? [{ type: 'image', url: imageUrl }] : []),
                ],
              },
            }
          item = {
            type: 'function_call',
            id: id + '-call',
            call_id: marker,
            name: selected,
            namespace: server.name,
            arguments: JSON.stringify(args),
            status: 'completed',
          }
        }
      }
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = (event: Row) => res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
    emit({ type: 'response.created', response: { id, status: 'in_progress', output: [] } })
    emit({ type: 'response.output_item.done', output_index: 0, item })
    emit({
      type: 'response.completed',
      response: {
        id,
        object: 'response',
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: 10,
          output_tokens: 1,
          total_tokens: 11,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    })
    res.end()
  })
  let owner: Awaited<ReturnType<typeof messageServiceFixture>> | undefined
  let app: Awaited<ReturnType<typeof harness>> | undefined, events: SessionEventLog | undefined
  let completed = false
  try {
    await mkdir(home)
    await new Promise<void>(r => model.listen(0, '127.0.0.1', r))
    const port = model.address()
    if (!port || typeof port === 'string') throw new Error('test server missing')
    await writeFile(
      path.join(home, 'models.json'),
      JSON.stringify({
        models: [{
          slug: 'fixture-model',
          display_name: 'Fixture',
          description: 'Loopback fixture',
          input_modalities: ['text', 'image'],
          supported_in_api: true,
          visibility: 'list',
          priority: 1,
          shell_type: 'shell_command',
          base_instructions: 'Test.',
          supported_reasoning_levels: [],
          experimental_supported_tools: [],
          supports_reasoning_summaries: false,
          supports_reasoning_summary_parameter: false,
          support_verbosity: false,
          supports_parallel_tool_calls: false,
          requires_sandboxed_review: false,
          truncation_policy: { mode: 'tokens', limit: 10000 },
        }],
      }),
    )
    await writeFile(
      path.join(home, 'config.toml'),
      [
        'model_catalog_json=' + JSON.stringify(path.join(home, 'models.json')),
        'model_provider="fixture"',
        'model="fixture-model"',
        'approval_policy="on-request"',
        'sandbox_mode="read-only"',
        '[mcp_servers.cordisx_models]',
        'enabled_tools=' + JSON.stringify(['codex_capabilities', toolName]),
        '[mcp_servers.cordisx_models.tools.' + toolName + ']',
        'approval_mode=' + JSON.stringify(approval === 'default' ? 'approve' : 'prompt'),
        ...['fixture', 'remote-fixture'].flatMap(
          id => [
            '[model_providers.' + id + ']',
            'name="' + id + '"',
            'base_url="http://127.0.0.1:' + port.port + '/v1"',
            'env_key="FIXTURE_KEY"',
            'wire_api="responses"',
          ],
        ),
      ].join('\n'),
      { mode: 0o600 },
    )
    app = await harness(undefined, undefined, undefined, {
      HOME: root,
      CODEX_HOME: home,
      CORDISX_NATIVE_AGENT_MODELS_BINDING: mcp.bindingPath,
      FIXTURE_KEY: 'synthetic',
      NO_PROXY: '127.0.0.1,localhost',
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
    }, { executable: executable!, args: ['app-server', '--stdio'] })
    let inbound = ''
    app.child.stdout.on('data', (chunk: string) => {
      inbound += chunk
      while (inbound.includes('\n')) {
        const end = inbound.indexOf('\n')
        const m = JSON.parse(inbound.slice(0, end))
        inbound = inbound.slice(end + 1)
        if (m.id !== undefined && m.method && m.method !== 'initialize') {
          const p = m.params ?? {}
          const approved = m.method === 'mcpServer/elicitation/request' && p.serverName === 'cordisx_models'
            && p._meta?.tool_name === toolName
          if (!approved) throw new Error('Unexpected native server request')
          if (approval === 'agent' && destination === remoteOnly) continue
          if (approval === 'changed' && destination === remoteOnly) owner!.retireService()
          app!.send({ id: m.id, result: { action: 'accept', content: {}, _meta: null } })
        }
      }
    })
    const server = app.server
    server.bindUnmarkedProviderGuard(
      nativeRemoteUnmarkedGuard({
        localSource: id => id === 'fixture' ? 'config' : undefined,
        readThreadProvider: nativeReadThreadProvider(server),
      }),
    )
    owner = await messageServiceFixture(port.port)
    bindDelegatedProviderStamp({
      remote: owner.remote,
      controller: owner.controller,
      attachedCodexMessages: owner.check,
      cdp: { queueReplayAllowed: (id) => id === destination },
      control: server,
      source: id => id === 'remote-fixture' ? 'remote' : 'config',
    })
    server.subscribeSessionEvents(event => {
      if (
        approval === 'agent' && remoteOnly && destination === remoteOnly && event.event === 'requested'
        && event.method === 'mcpServer/elicitation/request'
      ) {
        const p = event.params as Row
        void server.respondSessionRequest({
          reference: event.reference,
          requestId: event.requestId,
          threadId: p.threadId,
          result: { action: 'accept', content: {}, _meta: null },
        })
      }
    })
    events = new SessionEventLog(server)
    const scopes: { source: string; turn: string; target: string }[] = []
    withDiagnostics(journal, () =>
      mcp.bind({
        catalog: async () => [],
        controller: app,
        switchThread: async () => {},
        reserve: () => false,
        release: () => {},
        commit: () => {},
        attachedCodexMessages: async scope => {
          scopes.push(scope)
          return scope.target === destination && await owner!.check(scope)
        },
        ...sessionNativeAuthority(
          { nativeRequest: server.delegatedSessionRequest, inspectMessageRoute: server.inspectMessageRoute },
          app,
          async () => [
            ...await owner!.catalog(),
            {
              pluginId: 'fixture-service',
              providerId: 'fixture',
              models: [{ id: 'fixture-model', label: 'Fixture', aliases: [], supportsImageInput: true }],
            },
          ],
          events,
          undefined,
          false,
          { root: path.join(root, 'operations'), namespace: 'desktop' },
        ),
      }))
    app.send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'cordisx-integration', version: '1' }, capabilities: { experimentalApi: true } },
    })
    await vi.waitFor(async () => expect(JSON.parse(await app!.read()).id).toBe(1), { timeout: 10_000 })
    app.send({ method: 'initialized' })
    const create = async (modelProvider: string) =>
      ((await server.nativeRequest('thread/start', {
        cwd: root,
        model: 'fixture-model',
        modelProvider,
        approvalPolicy: 'on-request',
        sandbox: 'read-only',
        ...(modelProvider === 'remote-fixture'
          ? {
            config: {
              'model_providers.remote-fixture': {
                name: 'remote-fixture',
                base_url: 'http://127.0.0.1:' + port.port + '/v1',
                wire_api: 'responses',
                env_key: 'FIXTURE_KEY',
              },
            },
          }
          : {}),
      })) as Row).thread.id as string
    const source = await create('fixture'), local = await create('fixture'), remote = await create('remote-fixture')
    const turns = async (threadId: string) =>
      ((await server.nativeRequest('thread/read', { threadId, includeTurns: true })) as Row).thread.turns as Row[]
    const run = async (threadId: string, text: string) => {
      const result = (await server.nativeRequest('turn/start', {
        threadId,
        input: [{ type: 'text', text, text_elements: [] }],
      })) as Row
      await vi.waitFor(
        async () => expect((await turns(threadId)).find(t => t.id === result.turn.id)?.status).toBe('completed'),
        { timeout: 25_000 },
      )
    }
    await run(local, 'SEED')
    await run(remote, 'REMOTE_SEED')
    const binding = await owner.controller.prepareThreadResume({
      threadId: remote,
      providerId: 'remote-fixture',
      model: 'fixture-model',
    })
    expect(binding.kind).toBe('resume')
    if (binding.kind !== 'resume') throw Error('Test service did not supply an exact lease')
    const resumed = await server.nativeRequest('thread/resume', {
      threadId: remote,
      modelProvider: 'remote-fixture',
      model: 'fixture-model',
      config: binding.configOverrides,
      excludeTurns: true,
    }) as Row
    expect(resumed.thread.id).toBe(remote)
    expect(
      await owner.controller.completeThreadResume({
        threadId: remote,
        resumeToken: binding.resumeToken,
        succeeded: true,
      }),
    ).toBe(true)
    destination = local
    await run(source, 'PROBE_FIRST')
    await run(source, 'PROBE_REPEAT')
    remoteOnly = remote
    destination = remote
    await run(source, 'PROBE_PRECHECK')
    await run(source, 'PROBE_REMOTE')
    await run(source, 'PROBE_REMOTE_REPEAT')
    expect(issued.size).toBe(4)
    expect(scopes.every(s => s.source === source && !!s.turn)).toBe(true)
    expect(scopes.length).toBeGreaterThan(2)
    const matchingTurnIds = (history: Row[]) =>
      history.flatMap(turn =>
        turn.items.filter((item: Row) =>
          item.type === 'userMessage' && item.content.some((v: Row) => v.text === 'TARGET_SYNTHETIC_MARKER')
        ).map(() => turn.id)
      )
    const localMatches = matchingTurnIds(await turns(local)), remoteMatches = matchingTurnIds(await turns(remote))
    expect(localMatches).toHaveLength(1)
    const delivered = approval !== 'changed'
    expect(remoteMatches).toHaveLength(delivered ? 1 : 0)
    if (includeImage) {
      expect(deliveredImages).toBe(localMatches.length + remoteMatches.length)
      for (const [target, ids] of [[local, localMatches], [remote, remoteMatches]] as const) {
        for (const turn of (await turns(target)).filter(turn => ids.includes(turn.id))) {
          const input = turn.items.find((item: Row) => item.type === 'userMessage')
          expect(input.content.filter((part: Row) => part.type === 'image' && part.url === imageUrl)).toHaveLength(1)
        }
      }
    }
    const sourceHistory = await turns(source)
    const tools = sourceHistory.flatMap(t => t.items).filter(i => i.type === 'mcpToolCall')
    function responseFor(call: string) {
      const tool = tools.find(i => i.id === call)
      return JSON.parse(tool?.result?.content?.[0]?.text ?? JSON.stringify(responses[call] ?? null))
    }
    expect(discovery.size).toBe(3)
    expect(issued.has('PROBE_PRECHECK')).toBe(false)
    expect(selectedOperations).toEqual(new Map([['one-operation', toolName], ['remote-operation', toolName]]))
    for (const call of ['PROBE_FIRST', 'PROBE_PRECHECK', 'PROBE_REMOTE']) {
      expect(responseFor('ROUTE_' + call)).toMatchObject({
        capabilities: {
          messageSend: {
            automaticFallback: false,
            decisionBinding: 'same-owner-native-mcp-invocation',
            target: {
              sessionId: call === 'PROBE_FIRST' ? local : remote,
              state: 'ordinary',
            },
          },
        },
      })
    }
    const accepted = toolName === 'send_message' ? 'sent' : 'accepted'
    expect(responseFor('PROBE_FIRST')).toMatchObject({ status: accepted, turnId: localMatches[0] })
    expect(responseFor('PROBE_REPEAT')).toMatchObject({ repeated: true, turnId: localMatches[0] })
    const remoteReceipt = delivered
      ? { status: accepted, turnId: remoteMatches[0] }
      : { status: 'rejected', code: 'CX-SEND-PROVIDER' }
    expect(responseFor('PROBE_REMOTE')).toMatchObject(remoteReceipt)
    expect(responseFor('PROBE_REMOTE_REPEAT')).toMatchObject({ ...remoteReceipt, repeated: true })
    if (approval === 'default' && toolName === 'send_message') {
      const started = await server.nativeRequest('turn/start', {
        threadId: remote,
        input: [{ type: 'text', text: 'HOLD_DIRECT_STEER', text_elements: [] }],
      }) as Row
      const turnId = started.turn.id as string
      await vi.waitFor(() => expect(releaseHeldTurn).toBeTypeOf('function'), { timeout: 10_000 })
      app.send({
        id: 'direct-steer',
        method: 'turn/steer',
        params: {
          threadId: remote,
          expectedTurnId: turnId,
          input: [{ type: 'text', text: 'DIRECT_STEER_SYNTHETIC', text_elements: [] }],
        },
      })
      let receipt: Row | undefined
      for (let count = 0; count < 2000; count++) {
        const candidate = JSON.parse(await app.read(10_000)) as Row
        if (candidate.id === 'direct-steer') {
          receipt = candidate
          break
        }
      }
      expect(receipt).toMatchObject({ result: { turnId } })
      await vi.waitFor(async () => {
        const turn = (await turns(remote)).find(row => row.id === turnId)
        expect(JSON.stringify(turn?.items)).toContain('DIRECT_STEER_SYNTHETIC')
      }, { timeout: 10_000 })
      const readReceipt = async (id: string) => {
        for (let count = 0; count < 2000; count++) {
          const candidate = JSON.parse(await app!.read(10_000)) as Row
          if (candidate.id === id) return candidate
        }
      }
      const stableParams = {
        threadId: remote,
        expectedTurnId: turnId,
        clientUserMessageId: 'direct-stable',
        input: [{ type: 'text', text: 'DIRECT_STABLE_SYNTHETIC', text_elements: [] }],
      }
      app.send({ id: 'direct-stable-first', method: 'turn/steer', params: stableParams })
      expect(await readReceipt('direct-stable-first')).toMatchObject({ result: { turnId } })
      app.send({ id: 'direct-stable-repeat', method: 'turn/steer', params: stableParams })
      expect(await readReceipt('direct-stable-repeat')).toMatchObject({ error: { data: { code: 'CX-SEND-SCOPE' } } })
      await vi.waitFor(async () => {
        const turn = (await turns(remote)).find(row => row.id === turnId)
        const userItems = (turn?.items ?? []).filter((item: Row) => item.type === 'userMessage')
        expect(userItems.filter((item: Row) => JSON.stringify(item.content).includes('DIRECT_STABLE_SYNTHETIC')))
          .toHaveLength(1)
      }, { timeout: 10_000 })
      releaseHeldTurn?.()
    }
    await journal.close()
    const targetEvents = (await readThreadSendJournal(directory, remote)).events
    const sourceEvents = (await readThreadSendJournal(directory, source)).events
    const remoteAttempts = targetEvents.filter(event => event.phase === 'tool-result')
    expect(remoteAttempts).toHaveLength(2)
    expect(new Set(remoteAttempts.map(event => event.requestRef)).size).toBe(2)
    for (const event of remoteAttempts) {
      expect(event).toMatchObject({
        method: toolName,
        operationRef: diagnosticRef('remote-operation'),
        sourceThreadRef: diagnosticRef(source),
        targetThreadRef: diagnosticRef(remote),
        outcome: delivered ? 'accepted' : 'rejected',
        ...(delivered ? { turnRef: diagnosticRef(remoteMatches[0]!) } : { errorCode: remoteReceipt.code }),
      })
      expect(sourceEvents).toContainEqual(event)
    }
    expect(targetEvents).toContainEqual(
      expect.objectContaining({ phase: 'target-observed', providerRef: diagnosticRef('remote-fixture') }),
    )
    expect(targetEvents.filter(event => event.phase === 'native-request')).toHaveLength(1)
    expect(JSON.stringify(targetEvents)).not.toMatch(
      /TARGET_SYNTHETIC_MARKER|PROBE_REMOTE|remote-fixture|remote-operation/u,
    )
    const operationDirectory = path.join(root, 'operations', 'desktop')
    const files = (await readdir(operationDirectory)).filter(file => /^[a-f0-9]{64}\.json$/u.test(file))
    expect(files.length).toBeGreaterThan(0)
    const durableEntries = await Promise.all(
      files.map(async file => await readFile(path.join(operationDirectory, file), 'utf8')),
    )
    expect(durableEntries.some(entry => JSON.parse(entry).phase === 'accepted')).toBe(true)
    expect(durableEntries.join('\n')).not.toMatch(/TARGET_SYNTHETIC_MARKER|one-operation|remote-operation/u)
    completed = true
  } finally {
    events?.close()
    await app?.close()
    await mcp.close()
    await journal.close()
    await owner?.close()
    model.closeAllConnections()
    await new Promise<void>(resolve => model.close(() => resolve()))
    await SessionOperationStore.waitForMaintenance()
    if (completed) await rm(root, { recursive: true, force: true })
    else console.warn(`Synthetic failure evidence retained at ${root}`)
  }
}, 120_000)
