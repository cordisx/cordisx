import { expect, it, vi } from 'vitest'
import { ServiceContinuationAcpSources } from '../packages/cli/src/cli/service-continuation-acp-source.js'

function fixture() {
  const source = { providerId: 'acp-claude-code-example', remoteSessionId: 'source' }
  const session = {
    nativeId: 'native',
    creationOperationId: 'create',
    model: 'selected',
    cwd: '/fixture',
    effort: 'low',
  }
  const turn = {
    sessionId: source.remoteSessionId,
    state: 'completed',
    id: '1',
    inputText: 'question',
    text: 'response',
    privateNativeItem: 'omitted-private-event',
  }
  const observation = {
    session,
    sourceRoute: 'route-a',
    fingerprint: 'configuration',
    observationId: 'first-worker',
    busy: () => false,
    current: () => true,
  }
  const route = {
    runtime: 'claude-code',
    owner: {
      runtime: { platformSourceObservation: () => observation },
      store: {
        snapshot: () => ({
          externalTurns: { own: turn, foreign: { ...turn, sessionId: 'other', inputText: 'foreign' } },
        }),
      },
    },
  }
  const proof = vi.fn(async () => 'route-a')
  const subjects = new ServiceContinuationAcpSources({ get: () => route } as never, vi.fn(), proof)
  return { subjects, source, observation, turn, proof }
}

it('projects only this session’s recorded text and discloses the limits of the ACP transcript', async () => {
  const f = fixture(), result = await f.subjects.read(f.source)
  expect(result?.turns).toEqual([{
    id: '1',
    status: 'completed',
    items: [
      { type: 'userMessage', content: [{ type: 'text', text: 'question' }] },
      { type: 'agentMessage', text: 'response' },
    ],
  }])
  expect(result?.extraOmissions).toEqual(['unsupported', 'attachment', 'raw-reasoning', 'encrypted-reasoning'])
  f.observation.observationId = 'replacement-worker'
  expect((await f.subjects.read(f.source))?.sourceVersion).not.toBe(result?.sourceVersion)
  f.observation.busy = () => true
  expect((await f.subjects.read(f.source))?.hasActiveOrUncertainWork).toBe(true)
})

it('declines a changed service route, stale worker observation or over-budget projection', async () => {
  const f = fixture()
  f.proof.mockResolvedValueOnce('different')
  expect(await f.subjects.read(f.source)).toBeUndefined()
  f.observation.current = () => false
  expect(await f.subjects.read(f.source)).toBeUndefined()
  f.observation.current = () => true
  f.turn.text = 'x'.repeat(1_048_576)
  expect(await f.subjects.read(f.source)).toBeUndefined()
})
