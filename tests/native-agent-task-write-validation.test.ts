import { expect, it } from 'vitest'
import { NativeAgentTaskRouting } from '../packages/cli/src/launcher/native-agent-task-routing.js'

it('rechecks the existing task lease and permits retry only when known not dispatched', async () => {
  let leaseValid = true, catalogAvailable = true
  const controller: any = {
    prepareThreadResume: async () => ({ kind: 'resume', resumeToken: 'resume', configOverrides: {} }),
    validateThreadResumeWrite: async () => leaseValid,
    completeThreadResume: async () => true,
  }
  const tasks = new NativeAgentTaskRouting(controller, async () => catalogAvailable)
  const { token } = await tasks.prepare({ callId: 'call', sourceThreadId: 'source', providerId: 'service', model: 'm' })
  const first = { operationToken: token, method: 'thread/start' as const, requestId: 'first' }
  expect((await tasks.consume(first) as any).kind).toBe('dispatch')
  expect(await tasks.authorize(token, 'first')).toBe(true)
  catalogAvailable = false
  expect(await tasks.validateForWrite(token, 'first')).toBe(true)
  leaseValid = false
  expect(await tasks.validateForWrite(token, 'first')).toBe(false)
  await tasks.complete({ operationToken: token, requestId: 'first', succeeded: false, notDispatched: true })
  leaseValid = true
  catalogAvailable = true
  expect((await tasks.consume({ ...first, requestId: 'second' }) as any).kind).toBe('dispatch')
})
