import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { CodexChatConfiguration } from '../packages/cli/src/launcher/codex-chat-configuration.js'

test.each(['v1', 'v2'] as const)(
  'retains another session’s persisted reconciliation state when writing %s configuration',
  async version => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'codex-preserve-'))
    const configPath = path.join(root, 'config.json'), file = path.join(root, 'configuration.json')
    await ensureHomeConfig(configPath)
    const old = {
      revision: 4,
      application: 'submitted',
      fast: true,
      ...(version === 'v2'
        ? { projectAssociation: 'pending', project: { projectId: 'old', cwd: root, roots: [root] } }
        : {}),
    }
    const unknown = { revision: 7, application: 'unknown', reviewer: 'user' }
    await writeFile(
      file,
      JSON.stringify({
        schema: `cordisx.codex-chat-configuration/${version}`,
        records: { old, unknown },
      }),
    )
    const preferences = await ChatExecutionPreferences.open({
      file: path.join(root, 'execution.json'),
      configPath,
      appId: 'codex',
      profileId: 'default',
    })
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'thread/read') {
        return {
          thread: {
            id: params.threadId,
            status: { type: 'idle' },
            cwd: root,
            model: 'model',
            sandbox: { type: 'dangerFullAccess' },
          },
        }
      }
      if (method === 'thread/settings/update') {
        await preferences.observe(String(params.threadId), { ...params, serviceTier: 'default' })
        return {}
      }
      throw new Error('unexpected request')
    })
    const service = await CodexChatConfiguration.open({ preferences, file, request })
    try {
      const oldView = await service.call(version === 'v2' ? 'project' : 'fast', { sessionId: 'old' })
      expect(oldView).toMatchObject({ status: 'ok', application: 'unknown' })
      const changed = await Promise.all(
        ['new-one', 'new-two'].map(sessionId =>
          service.call('fast-set', { sessionId, fast: false, expectedRevision: 0 })
        ),
      )
      expect(changed).toMatchObject([{ status: 'applied' }, { status: 'applied' }])
      const saved = JSON.parse(await readFile(file, 'utf8'))
      expect(saved.schema).toBe(`cordisx.codex-chat-configuration/${version}`)
      expect(saved.records.old).toEqual(old)
      expect(saved.records.unknown).toEqual(unknown)
      expect(saved.records['new-one'].application).toBe('applied')
      expect(saved.records['new-two'].application).toBe('applied')
    } finally {
      await service.close()
      await preferences.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)
