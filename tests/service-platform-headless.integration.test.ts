import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { startHeadlessService } from '../packages/cli/src/cli/headless-service.js'

it('uses one lazily started service runtime for list, create and submit without Channel', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-core-runtime-'))
  const executable = path.join(root, 'fixture-codex')
  const count = path.join(root, 'launches')
  const settings = path.join(root, 'thread-settings')
  const output = path.join(root, 'approved-write')
  const configPath = path.join(root, 'config.json')
  await writeFile(
    configPath,
    JSON.stringify({
      ...createDefaultHomeConfig(),
      providers: [{
        id: 'fixture',
        kind: 'model-service',
        displayName: 'Fixture',
        baseUrl: 'https://example.test/v1',
        apiKeyEnv: 'FIXTURE_SERVICE_KEY',
        protocols: ['openai-responses'],
        models: { codex: ['fixture-model'] },
      }],
      environmentVariables: [{ name: 'FIXTURE_SERVICE_KEY', value: 'fixture-secret', enabled: true }],
    }),
  )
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
  if (req.id === 900 && req.method === undefined) {
    if (req.result?.decision === 'accept') fs.writeFileSync(process.env.FIXTURE_OUTPUT, 'approved');
    process.stdout.write(JSON.stringify({method: 'serverRequest/resolved', params: {threadId: 'session-1', requestId: 900}}) + '\\n');
    return;
  }
  let result = {};
  if (req.method === 'model/list') result = {data: [{id: 'model-1', model: 'model-1', displayName: 'Model 1', hidden: false, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{reasoningEffort: 'medium'}, {reasoningEffort: 'high'}]}], nextCursor: null};
  if (req.method === 'thread/list') result = {data: [...threads.values()], nextCursor: null};
  if (req.method === 'thread/start') {
    fs.writeFileSync(process.env.FIXTURE_SETTINGS, JSON.stringify(req.params));
    const thread = {id: 'session-1', cwd: req.params.cwd, modelProvider: req.params.modelProvider, model: req.params.model, status: {type: 'idle'}, turns: []};
    threads.set(thread.id, thread); result = {thread, model: req.params.model, reasoningEffort: req.params.config?.model_reasoning_effort ?? 'medium'};
  }
  if (req.method === 'thread/read') result = {thread: threads.get(req.params.threadId)};
  if (req.method === 'thread/settings/update') {
    process.stdout.write(JSON.stringify({method: 'thread/settings/updated', params: {threadId: req.params.threadId, threadSettings: {model: req.params.model, modelProvider: threads.get(req.params.threadId)?.modelProvider, effort: req.params.effort}}}) + '\\n');
  }
  if (req.method === 'turn/start') result = {turn: {id: 'turn-1'}};
  process.stdout.write(JSON.stringify({id: req.id, result}) + '\\n');
  if (req.method === 'turn/start') process.stdout.write(JSON.stringify({
    id: 900, method: 'item/fileChange/requestApproval',
    params: {threadId: 'session-1', turnId: 'turn-1', itemId: 'item-1', grantRoot: process.env.HOME}
  }) + '\\n');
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
    environment: {
      PATH: process.env.PATH,
      HOME: root,
      FIXTURE_COUNT: count,
      FIXTURE_SETTINGS: settings,
      FIXTURE_OUTPUT: output,
    },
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
    const codexConfig = await readFile(path.join(root, 'codex', 'config.toml'), 'utf8')
    expect(codexConfig).toContain('[model_providers.fixture]')
    expect(codexConfig).toContain('https://example.test/v1')
    expect(codexConfig).not.toContain('fixture-secret')
    expect(await platform.listModels({ providerIds: ['fixture'] })).toMatchObject({
      ok: true,
      value: { models: [{ ref: { providerId: 'fixture', modelId: 'fixture-model' } }] },
    })
    expect(await platform.listModels({ providerIds: ['openai'] })).toMatchObject({
      ok: true,
      value: {
        models: [{
          features: expect.arrayContaining([
            'reasoning-effort/high',
            'default-reasoning-effort/medium',
            'configure-idle-model/v1',
          ]),
        }],
      },
    })
    const created = await platform.createTask({
      model: { providerId: 'openai', modelId: 'model-1' },
      cwd: root,
      settings: { contract: 'cordisx.platform-creation-settings/v1', schemaVersion: 1, reasoningEffort: 'high' },
    })
    expect(created).toMatchObject({ ok: true, value: { ref: { remoteSessionId: 'session-1' } } })
    if (!created.ok) throw new Error('fixture session not created')
    expect(JSON.parse(await readFile(settings, 'utf8'))).toMatchObject({
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      config: { model_reasoning_effort: 'high' },
    })
    expect(
      await platform.controlTask({
        session: created.value.ref,
        action: 'configure-model-v1',
        expectedModelId: 'model-1',
        modelId: 'model-1',
        effort: 'medium',
      }),
    ).toMatchObject({ ok: true, value: { effort: 'medium' } })
    expect(await platform.submitTurn({ session: created.value.ref, message: 'synthetic test' }))
      .toMatchObject({ ok: true, value: { turnId: 'turn-1' } })
    await vi.waitFor(() => expect(service.approvals.list('session-1')).toHaveLength(1))
    const approval = service.approvals.list('session-1')[0]!
    expect(approval).toMatchObject({ state: 'pending', summary: expect.stringContaining(root) })
    await expect(readFile(output, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(
      await service.approvals.answer({
        id: approval.id,
        threadId: 'session-1',
        source: 'web',
        decision: 'accept',
        current: () => true,
      }),
    ).toMatchObject({ status: expect.stringMatching(/^(unknown|resolved)$/u) })
    await vi.waitFor(() =>
      expect(service.approvals.list('session-1')[0]).toMatchObject({
        state: 'resolved',
        source: 'web',
      })
    )
    expect(await readFile(output, 'utf8')).toBe('approved')
    expect(await platform.readTask({ session: created.value.ref })).toMatchObject({ ok: true })
    expect(await service.codex('list', {})).toMatchObject({
      status: 'ok',
      providers: expect.arrayContaining([
        expect.objectContaining({ providerId: 'openai' }),
        expect.objectContaining({ providerId: 'fixture' }),
      ]),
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
