import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { CodexChatConfiguration } from '../packages/cli/src/launcher/codex-chat-configuration.js'

async function freshHeadlessFixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'codex-full-project-')))
  const directory = path.join(root, 'project')
  await mkdir(directory)
  const configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({
    file: path.join(root, 'execution.json'),
    configPath,
    appId: 'codex',
    profileId: 'default',
  })
  let native: Record<string, unknown> = { id: 'chat', cwd: directory, status: { type: 'idle' } }
  const request = vi.fn(async (method: string) => {
    if (method === 'thread/read') return { thread: { id: native.id, cwd: native.cwd, status: native.status } }
    if (method === 'thread/resume') return { thread: { id: native.id }, ...native }
    throw new Error('unexpected request')
  })
  const projectRead = vi.fn(async () => ({ projectId: 'p', name: 'Project', cwd: directory, roots: [directory] }))
  const file = path.join(root, 'configuration.json')
  const authority = { preferences, file, request }
  const service = await CodexChatConfiguration.open({
    ...authority,
    headlessProjects: { project: projectRead } as never,
  })
  return {
    root,
    directory,
    preferences,
    service,
    authority,
    projectRead,
    file,
    setNative: (value: Record<string, unknown>) => native = { ...native, ...value },
    native: () => native,
  }
}

test('persists an explicitly authorized full-access project and fences inconsistent native readback', async () => {
  const f = await freshHeadlessFixture()
  try {
    const native = {
      id: 'chat',
      cwd: f.directory,
      status: { type: 'idle' },
      model: 'official',
      modelProvider: 'openai',
      sandbox: { type: 'dangerFullAccess' },
      activePermissionProfile: null,
      approvalPolicy: 'never',
    }
    f.setNative(native)
    const capture = await f.preferences.prepare('thread/start', {
      cwd: f.directory,
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
    })
    await f.preferences.complete(capture.captureId!, true, { thread: native, ...native })
    expect(await f.service.bindCreatedProject('chat', 'p', async () => true, true)).toBe(true)
    expect(await f.service.verifiedProjectSandbox('chat', f.preferences.read('local', 'chat')!.effective!)).toBe(false)
    const saved = JSON.parse(await readFile(f.file, 'utf8'))
    expect(saved).toMatchObject({
      schema: 'cordisx.codex-chat-configuration/v3',
      records: { chat: { fullAccessProject: true, application: 'applied' } },
    })
    const turn = await f.preferences.prepare('turn/start', { threadId: 'chat' })
    expect(turn.params).toMatchObject({ cwd: f.directory, sandboxPolicy: { type: 'dangerFullAccess' } })
    await f.preferences.abandon(turn.captureId!)
    const resume = await f.preferences.prepare('thread/resume', { threadId: 'chat' })
    expect(resume.params).toMatchObject({ cwd: f.directory, sandbox: 'danger-full-access' })
    await f.preferences.abandon(resume.captureId!)
    await f.service.close()
    const restored = await CodexChatConfiguration.open({
      ...f.authority,
      file: f.file,
      headlessProjects: { project: f.projectRead } as never,
    })
    try {
      const afterRestart = await f.preferences.prepare('turn/start', { threadId: 'chat' })
      expect(afterRestart.params).toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' } })
      await f.preferences.abandon(afterRestart.captureId!)
      await expect(f.preferences.prepare('turn/start', { threadId: 'chat', permissions: 'named' })).rejects.toThrow(
        'PROJECT_EXECUTION_UNCONFIRMED',
      )
      f.setNative({ cwd: f.root })
      await restored.observe('chat', f.native())
      await expect(f.preferences.prepare('turn/start', { threadId: 'chat' })).rejects.toThrow(
        'PROJECT_EXECUTION_UNCONFIRMED',
      )
      f.setNative({ cwd: f.directory, activePermissionProfile: null, sandbox: { type: 'workspaceWrite' } })
      await restored.observe('chat', f.native())
      await expect(f.preferences.prepare('turn/start', { threadId: 'chat' })).rejects.toThrow(
        'PROJECT_EXECUTION_UNCONFIRMED',
      )
      f.setNative({ cwd: f.directory, activePermissionProfile: { id: 'other' } })
      await restored.observe('chat', f.native())
      await expect(f.preferences.prepare('turn/start', { threadId: 'chat' })).rejects.toThrow(
        'PROJECT_EXECUTION_UNCONFIRMED',
      )
      f.setNative({ activePermissionProfile: null, sandbox: { type: 'dangerFullAccess' } })
      await restored.observe('chat', f.native())
      const uncertain = await f.preferences.prepare('turn/start', { threadId: 'chat' })
      await f.preferences.uncertain(uncertain.captureId!)
      // Prior uncertain outcome does not brick a full-access project thread once live native readback matches.
      const recovered = await f.preferences.prepare('turn/start', { threadId: 'chat' })
      expect(recovered.params).toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' } })
      expect(await f.preferences.pinQueueDispatch(recovered.captureId!)).toBe(true)
      await f.preferences.complete(recovered.captureId!, true, {
        turn: { id: 'recovered-turn' },
        sandbox: { type: 'dangerFullAccess' },
      })
      expect(f.preferences.read('local', 'chat')?.code).toBeUndefined()
    } finally {
      await restored.close()
    }
  } finally {
    await f.service.close()
    await f.preferences.close()
    await rm(f.root, { recursive: true, force: true })
  }
})
