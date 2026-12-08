import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { parseCordisXCli } from '../packages/cli/src/cli/parse.js'
import { runSupervisorCommand } from '../packages/cli/src/cli/supervisor-command.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { diagnosticRef } from '../packages/cli/src/diagnostics/context.js'
import { journalDirectory, SendJournal } from '../packages/cli/src/diagnostics/send-journal.js'

async function readQuery(root: string, args: string[]) {
  const lines: string[] = []
  await runSupervisorCommand(parseCordisXCli([...args, '--json']), {
    env: { CORDISX_HOME: root },
    stdout: value => lines.push(value),
  })
  return JSON.parse(lines.join(''))
}

it('queries missing profiles and legacy configuration without initializing or migrating the home', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-observe-'))
  try {
    const query = async () => {
      expect(await readQuery(root, ['status', 'codex', 'missing'])).toMatchObject({ status: 'stopped' })
      expect(await readQuery(root, ['logs', '--mode', 'service', 'codex', 'missing', '--thread', 'synthetic']))
        .toMatchObject({ events: [] })
    }
    await query()
    expect(await readdir(root)).toEqual([])
    const { marketplaceSources: _sources, ...legacy } = createDefaultHomeConfig()
    const text = JSON.stringify({
      ...legacy,
      marketplaceTrustSources: [{ url: 'https://example.org/trust.json', enabled: true }],
    })
    const config = path.join(root, 'config.json')
    await writeFile(config, text, { mode: 0o600 })
    const before = await stat(config)
    await query()
    expect(await readFile(config, 'utf8')).toBe(text)
    expect(await stat(config)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs })
    expect(await readdir(root)).toEqual(['config.json'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('reads only the send journal of the selected owner for the requested conversation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-owner-logs-'))
  try {
    for (const owner of ['codex', 'service:codex']) {
      const journal = new SendJournal({
        directory: journalDirectory(root, owner, 'default'),
        version: 'fixture',
        launchId: 'fixture',
      })
      journal.emit({
        event: 'delegated-send-stage',
        stage: 'native-request',
        method: 'session_send',
        threadRef: diagnosticRef('requested'),
        requestRef: diagnosticRef(owner),
      })
      await journal.close()
    }
    for (const owner of ['codex', 'service:codex']) {
      const args = owner === 'codex' ? [] : ['--mode', 'service']
      const result = await readQuery(root, ['logs', ...args, 'codex', 'default', '--thread', 'requested'])
      expect(result.events).toEqual([
        expect.objectContaining({ event: 'delegated-send-stage', requestRef: diagnosticRef(owner) }),
      ])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
