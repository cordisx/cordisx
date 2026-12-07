import { afterEach, expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { type DiagnosticEvent, diagnosticRef, withDiagnostics } from '../packages/cli/src/diagnostics/context.js'
import { projectDiagnostic } from '../packages/cli/src/diagnostics/journal.js'
import { ChannelAcpSessions } from '../packages/cli/src/launcher/channel-acp-sessions.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import type { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'

afterEach(() => vi.restoreAllMocks())

it.each(['route', 'initialize', 'session-new', 'save'] as const)(
  'records only safe, correlated evidence when ACP preparation fails in %s',
  async failingPhase => {
    const state = { externalSessions: {}, externalTurns: {} }
    let mutations = 0
    const store = {
      snapshot: () => state,
      mutate: async (change: (value: typeof state) => void) => {
        mutations++
        if (failingPhase === 'save' && mutations === 2) throw new Error('private-prompt-and-secret')
        change(state)
      },
    } as unknown as ChannelConversationStore
    const worker = {
      create: async () => {
        if (failingPhase === 'session-new') throw new Error('private-prompt-and-secret')
        return 'synthetic-native-id'
      },
      close: async () => {},
      transport: { closed: new Promise<void>(() => {}) },
    } as unknown as ChannelAcpWorker
    vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async input => {
      input.preparationProgress?.('initialize')
      if (failingPhase === 'initialize') throw new Error('CLAUDE_ACP_ADAPTER_UNAVAILABLE')
      return worker
    })
    const config = {
      ...createDefaultHomeConfig(),
      providers: failingPhase === 'route' ? [] : [{
        id: 'fixture',
        kind: 'model-service' as const,
        displayName: 'Fixture',
        baseUrl: 'https://fixture.invalid/v1',
        apiKeyEnv: 'KEY',
        protocols: ['anthropic-messages' as const],
        models: { claude: ['model'] },
      }],
      environmentVariables: [{ name: 'KEY', value: 'synthetic-secret', enabled: true }],
    }
    const sessions = new ChannelAcpSessions({ store, config: async () => config, env: {}, onDispatch: () => {} })
    const events: DiagnosticEvent[] = []
    const result = await withDiagnostics({ emit: event => events.push(event) }, () =>
      sessions.prepareSwitch({
        operationId: 'synthetic-operation',
        runtime: 'claude-code',
        providerId: 'fixture',
        model: 'model',
        cwd: '/synthetic',
        projectId: 'project',
        allowed: async () => true,
        current: () => true,
        signal: new AbortController().signal,
      }))
    expect(result.state).toBe('unknown')
    const failure = events.find(event => event.outcome === 'unknown')
    expect(failure).toMatchObject({
      event: 'acp-continuation-preparation',
      phase: failingPhase,
      operationRef: diagnosticRef('synthetic-operation'),
      errorCode: failingPhase === 'route'
        ? 'MODEL_SERVICE_UNAVAILABLE'
        : failingPhase === 'initialize'
        ? 'CLAUDE_ACP_ADAPTER_UNAVAILABLE'
        : 'unknown',
    })
    expect(projectDiagnostic(failure!)).toEqual(failure)
    expect(JSON.stringify(events)).not.toContain('private-prompt-and-secret')
    expect(JSON.stringify(events)).not.toContain('synthetic-secret')
    expect(JSON.stringify(events)).not.toContain('synthetic-operation')
    await sessions.close()
  },
)
