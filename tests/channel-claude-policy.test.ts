import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

it.each([
  { settings: {}, expected: 'safe' },
  { settings: { disableSideloadFlags: true }, expected: 'conflict' },
  { settings: { env: { ANTHROPIC_BASE_URL: 'https://private.example' } }, expected: 'conflict' },
  { settings: { apiKeyHelper: 'private-command' }, expected: 'conflict' },
])(
  'checks the exact adapter managed policy without printing its contents: $expected',
  async ({ settings, expected }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-claude-policy-'))
    const sdk = path.join(root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk')
    try {
      await mkdir(sdk, { recursive: true })
      await writeFile(path.join(root, 'adapter.cjs'), '')
      await writeFile(
        path.join(sdk, 'package.json'),
        JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', type: 'module', exports: './index.js' }),
      )
      await writeFile(
        path.join(sdk, 'index.js'),
        `export async function resolveSettings() { return ${
          JSON.stringify({ machinePolicy: { didNotLoad: false }, sources: [{ source: 'managed', settings }] })
        } }`,
      )
      const result = await promisify(execFile)(process.execPath, [
        path.resolve('packages/cli/assets/launcher/channel-claude-policy.mjs'),
        path.join(root, 'adapter.cjs'),
        root,
      ])
      expect(result.stdout).toBe(expected)
      expect(result.stderr).toBe('')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

it('fails closed when the adapter SDK cannot resolve managed policy', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-claude-policy-'))
  try {
    await writeFile(path.join(root, 'adapter.cjs'), '')
    await expect(
      promisify(execFile)(process.execPath, [
        path.resolve('packages/cli/assets/launcher/channel-claude-policy.mjs'),
        path.join(root, 'adapter.cjs'),
        root,
      ]),
    ).rejects.toMatchObject({ code: 1, stdout: '', stderr: '' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
