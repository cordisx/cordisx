import { mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { expect, it } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { readCodexDraftDefaults } from '../packages/cli/src/launcher/codex-creation-selection.js'

it('reads the owning profile defaults in a split native client without creating a second preference writer', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'draft-defaults-client-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const owner = await ChatExecutionPreferences.open({
    configPath,
    file: path.join(homeDir, 'chats.json'),
    appId: 'codex',
    profileId: 'default',
  })
  try {
    await owner.setCreationDefaults({ providerId: 'aiden', model: 'sol' }, 0)
    await owner.setDefaults({ effort: 'high' }, 0)
    const before = await readFile(configPath)
    const catalog = async () => [{ providerId: 'aiden', models: [{ id: 'sol' }] }] as any
    expect(await readCodexDraftDefaults(undefined, {}, catalog, { homeDir, profileId: 'default' })).toEqual({
      providerId: 'aiden',
      model: 'sol',
      reasoningEffort: 'high',
      pinned: true,
    })
    expect(await readFile(configPath)).toEqual(before)
    await expect(readFile(path.join(homeDir, 'chats.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await owner.setDefaults({ effort: 'low' }, 1)
    expect(await readCodexDraftDefaults(undefined, {}, catalog, { homeDir, profileId: 'default' }))
      .toMatchObject({ reasoningEffort: 'low' })
  } finally {
    await owner.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})
