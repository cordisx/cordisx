import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
    await expect(preferences.prepare('thread/resume', {
      threadId: 'fixture',
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
    })).rejects.toThrow('EXECUTION_STATE_UNCONFIRMED')
    expect(params).toEqual(original)
    expect(preferences.read('local', 'fixture')).toMatchObject({ application: 'saved', nativeObservationUnknown: true })
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('lets an explicit native resume replace an already applied Host setting', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-resume-applied-'))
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
    const initial = await preferences.prepare('turn/start', { threadId: 'fixture' })
    await preferences.complete(initial.captureId!, true, { turn: { id: 'synthetic' } })
    await preferences.observe('fixture', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    expect(preferences.read('local', 'fixture')?.application).toBe('applied')
    const resumed = await preferences.prepare('thread/resume', {
      threadId: 'fixture',
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
    })
    expect(resumed.params).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request' })
    await preferences.complete(resumed.captureId!, true, {
      thread: { id: 'fixture' },
      sandbox: { type: 'readOnly', networkAccess: false },
      approvalPolicy: 'on-request',
    })
    const next = await preferences.prepare('turn/start', { threadId: 'fixture' })
    expect(next.params.sandboxPolicy?.type).not.toBe('dangerFullAccess')
    expect(next.params.approvalPolicy).not.toBe('never')
    await preferences.abandon(next.captureId!)
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('does not treat a loaded resume acknowledged with old approval as an applied newer policy', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-resume-stale-'))
  const configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({
    file: path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json'),
    configPath,
    appId: 'codex',
    profileId: 'default',
  })
  try {
    await preferences.set('local', 'fixture', { approval: 'never' }, 0)
    const first = await preferences.prepare('turn/start', { threadId: 'fixture' })
    await preferences.complete(first.captureId!, true, { turn: { id: 'first' } })
    await preferences.observe('fixture', { approvalPolicy: 'never' })
    await preferences.set('local', 'fixture', { approval: 'on-request' }, 1)
    const resume = await preferences.prepare('thread/resume', { threadId: 'fixture', approvalPolicy: 'never' })
    await preferences.complete(resume.captureId!, true, { thread: { id: 'fixture' }, approvalPolicy: 'never' })
    expect(preferences.read('local', 'fixture')).toMatchObject({ revision: 2, application: 'submitted' })
    expect(preferences.read('local', 'fixture')?.appliedRevision).not.toBe(2)
    await preferences.invalidateObservation('fixture', { approvalPolicy: 'never' })
    await expect(preferences.prepare('turn/start', { threadId: 'fixture', approvalPolicy: 'never' }))
      .rejects.toThrow('EXECUTION_STATE_UNCONFIRMED')
    expect(preferences.read('local', 'fixture')).toMatchObject({ revision: 2, override: { approval: 'on-request' } })
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['submitted', 'unknown', 'no-override'] as const)(
  'reads legacy v1 %s records without inventing confirmation or rewriting the file',
  async state => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-legacy-'))
    const configPath = path.join(root, 'config.json')
    await ensureHomeConfig(configPath)
    const file = path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
    await mkdir(path.dirname(file), { recursive: true })
    const row = {
      hostId: 'local',
      threadId: 'fixture',
      revision: 1,
      defaultsRevision: 0,
      capturedDefaults: {},
      application: state === 'submitted' ? 'submitted' : 'unknown',
      appliedRevision: 1,
      ...(state === 'no-override' ? {} : { override: { execution: 'full-access' } }),
      nativeObservationUnknown: true,
      nativeObservationFields: ['sandbox'],
      effective: {},
    }
    const document = {
      schema: 'cordisx.chat-execution-preferences/v1',
      records: { [JSON.stringify(['local', 'fixture'])]: row },
    }
    const original = JSON.stringify(document)
    await writeFile(file, original)
    const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    try {
      const params = { threadId: 'fixture', sandboxPolicy: { type: 'readOnly', networkAccess: false } }
      if (state === 'no-override') {
        const prepared = await preferences.prepare('turn/start', params)
        expect(prepared.params).toMatchObject(params)
        await preferences.abandon(prepared.captureId!)
      } else {
        await expect(preferences.prepare('turn/start', params)).rejects.toThrow('EXECUTION_STATE_UNCONFIRMED')
      }
      expect(await readFile(file, 'utf8')).toBe(original)
    } finally {
      await preferences.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it.each([true, false])(
  'does not upgrade an unversioned legacy applied snapshot into proof: %s',
  async matches => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-legacy-applied-'))
    const configPath = path.join(root, 'config.json')
    await ensureHomeConfig(configPath)
    const file = path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
    await mkdir(path.dirname(file), { recursive: true })
    const row = {
      hostId: 'local',
      threadId: 'fixture',
      revision: 1,
      defaultsRevision: 0,
      capturedDefaults: {},
      application: 'applied',
      appliedRevision: 1,
      override: { execution: 'full-access' },
      submittedSettings: { execution: 'full-access' },
      effective: { sandbox: { type: matches ? 'dangerFullAccess' : 'readOnly' } },
    }
    await writeFile(
      file,
      JSON.stringify({
        schema: 'cordisx.chat-execution-preferences/v1',
        records: { [JSON.stringify(['local', 'fixture'])]: row },
      }),
    )
    const original = await readFile(file, 'utf8')
    const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    try {
      expect(preferences.read('local', 'fixture')).toMatchObject({
        application: 'unknown',
        code: 'NATIVE_OBSERVATION_UNCONFIRMED',
      })
      await expect(preferences.prepare('turn/start', { threadId: 'fixture' })).rejects.toThrow(
        'EXECUTION_STATE_UNCONFIRMED',
      )
      expect(await readFile(file, 'utf8')).toBe(original)
      await preferences.invalidateObservation('fixture', { sandboxPolicy: { type: 'readOnly' } })
      const current = preferences.read('local', 'fixture')!
      expect(current.appliedRevision).toBe(1)
      expect(current.verifiedAppliedRevision).toBeUndefined()
      const params = { threadId: 'fixture', sandboxPolicy: { type: 'readOnly', networkAccess: false } }
      await expect(preferences.prepare('turn/start', params)).rejects.toThrow('EXECUTION_STATE_UNCONFIRMED')
      const persisted = JSON.parse(await readFile(file, 'utf8'))
      expect(persisted.schema).toBe('cordisx.chat-execution-preferences/v1')
      expect(persisted.records[JSON.stringify(['local', 'fixture'])].appliedRevision).toBe(1)
      await preferences.observe('fixture', { sandboxPolicy: { type: 'dangerFullAccess' } })
      expect(preferences.read('local', 'fixture')).toMatchObject({ application: 'applied', verifiedAppliedRevision: 1 })
      const prepared = await preferences.prepare('turn/start', params)
      expect(prepared.params).toMatchObject(params)
      await preferences.abandon(prepared.captureId!)
    } finally {
      await preferences.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it('preserves a complete, narrower native resume over an unverified legacy applied override', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-legacy-native-'))
  const configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(
    file,
    JSON.stringify({
      schema: 'cordisx.chat-execution-preferences/v1',
      records: {
        [JSON.stringify(['local', 'fixture'])]: {
          hostId: 'local',
          threadId: 'fixture',
          revision: 1,
          defaultsRevision: 0,
          capturedDefaults: {},
          application: 'applied',
          appliedRevision: 1,
          override: { execution: 'full-access', approval: 'never' },
          effective: { sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never' },
        },
      },
    }),
  )
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    const native = { threadId: 'fixture', sandbox: 'read-only', approvalPolicy: 'on-request' }
    const prepared = await preferences.prepare('thread/resume', native)
    expect(prepared.params).toMatchObject(native)
    await preferences.complete(prepared.captureId!, true, {
      thread: { id: 'fixture' },
      sandbox: { type: 'dangerFullAccess' },
      approvalPolicy: 'never',
    })
    expect(preferences.read('local', 'fixture')).toMatchObject({
      application: 'submitted',
      override: { execution: 'read-only', approval: 'on-request' },
    })
    const next = await preferences.prepare('turn/start', { threadId: 'fixture' })
    expect(next.params).toMatchObject({ sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' })
    await preferences.abandon(next.captureId!)
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['missing-approval', 'unrestricted', 'offline-observation', 'new-saved'] as const)(
  'keeps an ambiguous legacy/native execution conflict unconfirmed: %s',
  async scenario => {
    const root = await mkdtemp(
      path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-legacy-negative-'),
    )
    const configPath = path.join(root, 'config.json')
    await ensureHomeConfig(configPath)
    const file = path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      JSON.stringify({
        schema: 'cordisx.chat-execution-preferences/v1',
        records: {
          [JSON.stringify(['local', 'fixture'])]: {
            hostId: 'local',
            threadId: 'fixture',
            revision: 1,
            defaultsRevision: 0,
            capturedDefaults: {},
            application: scenario === 'new-saved' ? 'saved' : 'applied',
            appliedRevision: 1,
            override: { execution: 'full-access', approval: 'never' },
            ...(scenario === 'offline-observation'
              ? { nativeObservationUnknown: true, nativeObservationFields: ['sandbox', 'approvalPolicy'] }
              : {}),
          },
        },
      }),
    )
    const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    try {
      const params = {
        threadId: 'fixture',
        sandbox: scenario === 'unrestricted' ? 'danger-full-access' : 'read-only',
        ...(scenario === 'missing-approval' ? {} : { approvalPolicy: 'on-request' }),
      }
      if (scenario === 'new-saved') {
        // A fresh Host save remains authoritative and must not be replaced by a stale native default.
        const prepared = await preferences.prepare('thread/resume', params)
        expect(prepared.params).toMatchObject({ sandbox: 'danger-full-access', approvalPolicy: 'never' })
        await preferences.abandon(prepared.captureId!)
      } else {
        await expect(preferences.prepare('thread/resume', params)).rejects.toThrow('EXECUTION_STATE_UNCONFIRMED')
      }
    } finally {
      await preferences.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it.each(['none', 'partial'] as const)(
  'does not verify a new settings revision from an old snapshot when the native receipt is %s',
  async receipt => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-stale-proof-'))
    const configPath = path.join(root, 'config.json')
    await ensureHomeConfig(configPath)
    const preferences = await ChatExecutionPreferences.open({
      file: path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json'),
      configPath,
      appId: 'codex',
      profileId: 'default',
    })
    try {
      const choice = { execution: 'full-access', approval: 'never' } as const
      await preferences.set('local', 'fixture', choice, 0)
      const first = await preferences.prepare('turn/start', { threadId: 'fixture' })
      await preferences.complete(first.captureId!, true, { turn: { id: 'first' } })
      await preferences.observe('fixture', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
      expect(preferences.read('local', 'fixture')?.application).toBe('applied')
      await preferences.set('local', 'fixture', choice, 1)
      const resume = await preferences.prepare('thread/resume', { threadId: 'fixture' })
      await preferences.complete(resume.captureId!, true, {
        thread: { id: 'fixture' },
        ...(receipt === 'partial' ? { approvalPolicy: 'never' } : {}),
      })
      const current = preferences.read('local', 'fixture')!
      expect(current).toMatchObject({ revision: 2, application: 'submitted' })
      expect(current.verifiedAppliedRevision).not.toBe(2)
      await preferences.invalidateObservation('fixture', { sandboxPolicy: { type: 'readOnly' } })
      await expect(preferences.prepare('turn/start', { threadId: 'fixture' }))
        .rejects.toThrow('EXECUTION_STATE_UNCONFIRMED')
    } finally {
      await preferences.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it('does not combine a partial new native observation with stale settings to verify a new revision', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-partial-proof-'))
  const configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({
    file: path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json'),
    configPath,
    appId: 'codex',
    profileId: 'default',
  })
  try {
    const choice = { execution: 'full-access', approval: 'never' } as const
    await preferences.set('local', 'fixture', choice, 0)
    const first = await preferences.prepare('turn/start', { threadId: 'fixture' })
    await preferences.complete(first.captureId!, true, { turn: { id: 'first' } })
    await preferences.observe('fixture', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    await preferences.set('local', 'fixture', choice, 1)
    const resume = await preferences.prepare('thread/resume', { threadId: 'fixture' })
    await preferences.complete(resume.captureId!, true, { thread: { id: 'fixture' } })
    await preferences.observe('fixture', { approvalPolicy: 'never' })
    expect(preferences.read('local', 'fixture')).toMatchObject({ revision: 2, application: 'submitted' })
    await preferences.observe('fixture', { sandboxPolicy: { type: 'dangerFullAccess' } })
    expect(preferences.read('local', 'fixture')).toMatchObject({ revision: 2, application: 'submitted' })
    await preferences.observe('fixture', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    expect(preferences.read('local', 'fixture')).toMatchObject({
      revision: 2,
      application: 'applied',
      verifiedAppliedRevision: 2,
    })
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('does not invent a verified permission revision when no permission target was requested', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-empty-proof-'))
  const configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({
    file: path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json'),
    configPath,
    appId: 'codex',
    profileId: 'default',
  })
  try {
    const captured = await preferences.prepare('turn/start', { threadId: 'fixture' })
    await preferences.complete(captured.captureId!, true, { turn: { id: 'synthetic' } })
    expect(preferences.read('local', 'fixture')?.verifiedAppliedRevision).toBeUndefined()
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('retains an already verified revision across a later inherited turn after restart', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-verified-restart-'))
  const configPath = path.join(root, 'config.json')
  const file = path.join(root, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  await ensureHomeConfig(configPath)
  let preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    await preferences.set('local', 'fixture', { execution: 'read-only' }, 0)
    const first = await preferences.prepare('turn/start', { threadId: 'fixture' })
    await preferences.complete(first.captureId!, true, { turn: { id: 'first' } })
    await preferences.observe('fixture', { sandboxPolicy: { type: 'readOnly', networkAccess: false } })
    expect(preferences.read('local', 'fixture')?.verifiedAppliedRevision).toBe(1)
    await preferences.close()
    preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    const next = await preferences.prepare('turn/start', { threadId: 'fixture' })
    await preferences.complete(next.captureId!, true, { turn: { id: 'second' } })
    expect(preferences.read('local', 'fixture')).toMatchObject({ application: 'applied', verifiedAppliedRevision: 1 })
    const third = await preferences.prepare('turn/start', { threadId: 'fixture' })
    await preferences.abandon(third.captureId!)
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})
