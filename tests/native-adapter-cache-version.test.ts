import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { cacheIdentity } from '../packages/cli/src/launcher/native-adapter-cache.js'

it('does not reuse analyses produced before the distinct queue carrier change', () => {
  const resources = [{ url: 'app://-/assets/fixture.js', source: 'synthetic resource' }]
  const digest = (value: string) => createHash('sha256').update(value).digest('hex')
  const legacy = digest(JSON.stringify({
    adapterIdentity: 'builtin:fixture',
    analyzerVersion: 14,
    appVersion: 'fixture',
    buildNumber: '1',
    resources: [{ url: resources[0]!.url, sha256: digest(resources[0]!.source) }],
  }))
  expect(cacheIdentity('fixture', '1', resources, 'builtin:fixture')).not.toBe(legacy)
})
