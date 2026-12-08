import { expect, it } from 'vitest'
import { type DiagnosticEvent, withDiagnostics } from '../packages/cli/src/diagnostics/context.js'
import { projectDiagnostic } from '../packages/cli/src/diagnostics/journal.js'
import { observeDelegatedSends } from '../packages/cli/src/launcher/delegated-send-diagnostics.js'

it('records only an allowlisted association detail with the original operation and source references', async () => {
  const events: DiagnosticEvent[] = []
  const send = withDiagnostics({ emit: event => events.push(event) }, () =>
    observeDelegatedSends(async () => ({
      status: 'rejected',
      reason: 'send-association-unavailable',
      code: 'CX-SEND-EXACT-AUTH',
      associationDetail: 'desktop-decision-unavailable',
    })))
  await send('unified-session:send', {
    sessionId: 'target',
    operationId: 'operation',
    params: { input: [{ text: 'PRIVATE_CONTENT' }] },
  }, { 'openai/threadId': 'source' })
  const result = events.map(projectDiagnostic).find(event => event.phase === 'tool-result')
  expect(result).toMatchObject({
    errorCode: 'CX-SEND-EXACT-AUTH',
    associationDetail: 'desktop-decision-unavailable',
    outcome: 'rejected',
  })
  expect(result?.operationRef).toMatch(/^[a-f0-9]{20}$/u)
  expect(result?.sourceThreadRef).toMatch(/^[a-f0-9]{20}$/u)
  expect(JSON.stringify(events)).not.toContain('PRIVATE_CONTENT')
  expect(projectDiagnostic({ event: 'delegated-send-stage', associationDetail: 'PRIVATE_CONTENT' }))
    .not.toHaveProperty('associationDetail')
})
