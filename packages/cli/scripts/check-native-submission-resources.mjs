import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { extractFile } from '@electron/asar'
import { nativeSubmissionTransformsForApp } from '../dist/src/launcher/native-adapter-analysis.js'
import { readNativeSubmissionResources } from '../dist/src/launcher/native-app-resources.js'
import { checkNativeReleaseIntegrity } from './check-native-release-integrity.mjs'
import { discoverNativeAccountCapability } from '../dist/src/launcher/native-account-structure.js'

const { values } = parseArgs({
  options: { app: { type: 'string' }, 'resources-dir': { type: 'string' }, 'verify-integrity': { type: 'boolean' } },
})
if (Boolean(values.app) === Boolean(values['resources-dir'])) {
  throw new Error('Specify exactly one of --app or --resources-dir')
}
let identity = { appVersion: 'unknown (resource directory)', buildNumber: 'unknown' }
if (values['verify-integrity'] && !values.app) throw new Error('Use --verify-integrity with --app')
const integrity = values['verify-integrity'] ? checkNativeReleaseIntegrity(values.app) : undefined
let resources
if (values.app) {
  const contents = path.join(values.app, 'Contents')
  const manifest = JSON.parse(extractFile(path.join(contents, 'Resources/app.asar'), 'package.json').toString())
  identity = { appVersion: manifest.version, buildNumber: manifest.codexBuildNumber }
  resources = readNativeSubmissionResources(contents)
} else {
  const root = values['resources-dir']
  const files = (await readdir(root)).filter(file =>
    /^app-(?:initial|primary|shared)-(?!transformed)[^.]+\.js$/u.test(file)
  )
  resources = await Promise.all(
    files.map(async file => ({ url: `app://-/assets/${file}`, source: await readFile(path.join(root, file), 'utf8') })),
  )
}
let transforms = []
let incompatibility
try {
  transforms = nativeSubmissionTransformsForApp(identity.appVersion, identity.buildNumber, resources)
} catch (error) {
  // No source code or arbitrary adapter error text in the machine-readable result.
  const capability = /Native capability ([a-z0-9-]+): expected one structure, found (\d+)/u.exec(String(error))
  incompatibility = capability
    ? { reason: 'structural-capability-mismatch', capability: capability[1], matches: Number(capability[2]) }
    : { reason: 'adapter-analysis-failed' }
  process.exitCode = 1
}
const result = transforms.map(transform => {
  const input = resources.find(resource => resource.url === transform.url)
  const transformed = transform.transform(input.source)
  return { url: transform.url, sha256: transform.sha256, anchorMatches: transformed.anchorMatches }
})
const initial = resources.find(resource => resource.url.includes('/app-initial-'))
let accountCapability = { status: 'not-evaluated' }
if (initial) {
  try {
    accountCapability = discoverNativeAccountCapability(initial)
  } catch {
    accountCapability = { status: 'unavailable' }
  }
}
console.log(
  JSON.stringify(
    {
      evidence: 'read-only resource compatibility, not native end-to-end',
      ...identity,
      ...(integrity ? { integrity } : {}),
      analyzedResourceCount: resources.length,
      ...(incompatibility ? { incompatibility } : {}),
      resources: result,
      accountCapability,
    },
    null,
    2,
  ),
)
