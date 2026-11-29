import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { startHeadlessService } from '../packages/cli/src/cli/headless-service.js'

it('uses one lazily started service runtime for list, create and submit without Channel', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-core-runtime-'))
  const executable = path.join(root, 'fixture-codex')
  const count = path.join(root, 'launches')
  const configPath = path.join(root, 'config.json')
  await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()))
  await writeFile(
    executable,
    `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.172.0\\n'); process.exit(0); }
fs.appendFileSync(process.env.FIXTURE_COUNT, 'start\\n');
const threads = new Map();
readline.createInterface({input: process.stdin}).on('line', line => {
  const req = JSON.parse(line); if (req.id === undefined) return;
  let result = {};
  if (req.method === 'model/list') result = {data: [{id: 'model-1', model: 'model-1', displayName: 'Model 1', hidden: false, isDefault: true}], nextCursor: null};
  if (req.method === 'thread/list') result = {data: [...threads.values()], nextCursor: null};
  if (req.method === 'thread/start') {
    const thread = {id: 'session-1', cwd: req.params.cwd, modelProvider: req.params.modelProvider, turns: []};
    threads.set(thread.id, thread); result = {thread, model: req.params.model};
  }
  if (req.method === 'thread/read') result = {thread: threads.get(req.params.threadId)};
  if (req.method === 'turn/start') result = {turn: {id: 'turn-1'}};
  process.stdout.write(JSON.stringify({id: req.id, result}) + '\\n');
});
`,
  )
  await chmod(executable, 0o755)
  const service = await startHeadlessService({
    configPath,
    homeDir: root,
    appId: 'codex',
    profileId: 'default',
    userHome: root,
    codexHome: path.join(root, 'codex'),
    codexExecutable: executable,
    cwd: root,
    environment: { PATH: process.env.PATH, HOME: root, FIXTURE_COUNT: count },
    generation: 'fixture-owner',
    report: () => {},
  })
  try {
    expect(service.channel).toBeUndefined()
    const platform = service.platform!
    expect(
      await Promise.all([
        platform.listTasks({ providerIds: ['openai'] }),
        platform.listTasks({ providerIds: ['openai'] }),
      ]),
    ).toMatchObject([{ ok: true }, { ok: true }])
    const created = await platform.createTask({ model: { providerId: 'openai', modelId: 'model-1' }, cwd: root })
    expect(created).toMatchObject({ ok: true, value: { ref: { remoteSessionId: 'session-1' } } })
    if (!created.ok) throw new Error('fixture session not created')
    expect(await platform.submitTurn({ session: created.value.ref, message: 'synthetic test' }))
      .toMatchObject({ ok: true, value: { turnId: 'turn-1' } })
    expect(await platform.readTask({ session: created.value.ref })).toMatchObject({ ok: true })
    expect(await service.codex('list', {})).toMatchObject({
      status: 'ok',
      providers: [{ providerId: 'openai' }],
    })
    expect(
      await service.codex('execution:execution-settings-set', {
        sessionId: 'session-1',
        settings: { effort: 'high' },
        expectedRevision: 0,
      }),
    ).toMatchObject({ status: 'ok', settings: { revision: 1, override: { effort: 'high' } } })
    expect(await service.codex('execution:execution-settings', { sessionId: 'session-1' }))
      .toMatchObject({ status: 'ok', settings: { revision: 1, override: { effort: 'high' } } })
    expect(await service.codex('execution:execution-settings', { sessionId: 'missing' }))
      .toMatchObject({ status: 'rejected', code: 'SESSION_NOT_FOUND' })
    expect(await readFile(count, 'utf8')).toBe('start\n')
  } finally {
    await service.close()
    await rm(root, { recursive: true, force: true })
  }
})
