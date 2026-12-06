import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'

it('does not treat matching request and saved policy as proof of the latest native choice', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-equal-'))
  const configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({
    file: path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json'),
    configPath,
    appId: 'codex',
    profileId: 'default',
  })
  try {
    await preferences.set('local', 'fixture', { execution: 'full-access', approval: 'never' }, 0)
    await preferences.invalidateObservation('fixture', {
      sandboxPolicy: { type: 'readOnly' },
      approvalPolicy: 'on-request',
    })
    const params = {
      threadId: 'fixture',
      sandboxPolicy: { type: 'dangerFullAccess' },
      approvalPolicy: 'never',
      input: [{ type: 'text', text: 'synthetic', text_elements: [] }, { type: 'localImage', path: '/synthetic.png' }],
    }
    const original = structuredClone(params)
    await expect(preferences.prepare('turn/start', params)).rejects.toThrow('EXECUTION_STATE_UNCONFIRMED')
    expect(params).toEqual(original)
    expect(preferences.read('local', 'fixture')).toMatchObject({ application: 'saved', nativeObservationUnknown: true })
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})
