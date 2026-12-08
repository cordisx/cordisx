import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'

describe('unconfirmed native reasoning effort', () => {
  it('preserves an explicit native effort or inheritance without replaying a stale saved effort', async () => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-effort-unconfirmed-'))
    const configPath = path.join(root, 'config.json')
    await ensureHomeConfig(configPath)
    const preferences = await ChatExecutionPreferences.open({
      file: path.join(root, 'chat-execution.json'),
      configPath,
      appId: 'codex',
      profileId: 'default',
    })
    try {
      await preferences.set('local', 'fixture', { effort: 'max', execution: 'read-only', approval: 'on-request' }, 0)
      await preferences.invalidateObservation('fixture', { effort: 'high' })
      for (const effort of ['max', 'high', undefined]) {
        const params = { threadId: 'fixture', ...(effort === undefined ? {} : { effort }) }
        const prepared = await preferences.prepare('turn/start', params)
        expect(prepared.params.effort).toBe(effort)
        expect(prepared.params).toMatchObject({ sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' })
        expect(await preferences.pinQueueDispatch(prepared.captureId!)).toBe(true)
        await preferences.unpinQueueDispatch(prepared.captureId!)
        await preferences.abandon(prepared.captureId!)
      }
      const resumed = await preferences.prepare('thread/resume', {
        threadId: 'fixture',
        config: { model_reasoning_effort: 'high' },
      })
      expect(resumed.params).toMatchObject({
        config: { model_reasoning_effort: 'high' },
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
      })
      await preferences.abandon(resumed.captureId!)
      expect(preferences.read('local', 'fixture')).toMatchObject({
        override: { effort: 'max' },
        nativeObservationUnknown: true,
        nativeObservationFields: ['reasoningEffort'],
      })
      await preferences.observe('fixture', { effort: 'high' })
      const observed = await preferences.prepare('turn/start', { threadId: 'fixture' })
      expect(observed.params.effort).toBe('high')
      await preferences.abandon(observed.captureId!)
      await preferences.invalidateObservation('fixture', { sandboxPolicy: { type: 'dangerFullAccess' } })
      await expect(preferences.prepare('turn/start', { threadId: 'fixture', effort: 'high' }))
        .rejects.toThrow('EXECUTION_STATE_UNCONFIRMED')
    } finally {
      await preferences.close()
    }
  })
})
