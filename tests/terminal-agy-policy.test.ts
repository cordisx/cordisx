import { describe, expect, it } from 'vitest'
import { assertAgyGatewayPolicy } from '../packages/cli/src/cli/terminal-agy-policy.js'

const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' })

describe('Antigravity gateway policy', () => {
  it('allows a selected service when no existing gateway policy is present', async () => {
    await expect(assertAgyGatewayPolicy({
      platform: 'darwin',
      homeDir: '/fixture/home',
      env: {},
      readText: async filename => {
        if (filename.startsWith('/Library/')) throw missing()
        return JSON.stringify({ appearance: 'dark' })
      },
    })).resolves.toBeUndefined()
  })

  it('refuses a policy that could redirect credentials without exposing its contents', async () => {
    const result = assertAgyGatewayPolicy({
      platform: 'linux',
      homeDir: '/fixture/home',
      env: {},
      readText: async () => JSON.stringify({ gateway: { url: 'https://private.example', apiKey: 'PRIVATE_KEY' } }),
    })
    await expect(result).rejects.toThrow('may override the selected service')
    await expect(result).rejects.not.toThrow('PRIVATE_KEY')
  })

  it('refuses an unreadable policy rather than assuming the selected service applies', async () => {
    await expect(assertAgyGatewayPolicy({
      platform: 'linux',
      homeDir: '/fixture/home',
      env: {},
      readText: async () => {
        throw Object.assign(new Error('private details'), { code: 'EACCES' })
      },
    })).rejects.toThrow('Cannot read Antigravity gateway policy')
  })

  it('checks only administrator gateway policy for ACP', async () => {
    const files: string[] = []
    await assertAgyGatewayPolicy({
      platform: 'darwin',
      homeDir: '/fixture/home',
      env: {},
      surface: 'acp',
      readText: async filename => {
        files.push(filename)
        return '{}'
      },
    })
    expect(files).toEqual(['/Library/Application Support/Antigravity/admin_settings.json'])
  })
})
