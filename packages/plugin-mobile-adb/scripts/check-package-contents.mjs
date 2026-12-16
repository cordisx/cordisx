import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { npmPackItem } from '../../../scripts/npm-pack-report.mjs'

const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url))
const output = execFileSync(
  'npm',
  ['pack', '--dry-run', '--json', '--workspace=@cordisx/plugin-mobile-adb', '--ignore-scripts'],
  { cwd: repositoryRoot, encoding: 'utf8' },
)
const report = JSON.parse(output)
const files = npmPackItem(report, '@cordisx/plugin-mobile-adb').files?.map(file => file.path)
if (!Array.isArray(files)) throw new Error('npm pack did not report package contents')
for (
  const required of [
    'package.json',
    'cordisx.plugin.json',
    'cordisx-package.json',
    'runtime-manifest.json',
    'README.md',
    'LICENSE',
    'CORDISX-INDEPENDENT-PLUGIN-EXCEPTION.md',
    'assets/mobile-adb.svg',
    'dist/index.js',
    'dist/index.d.ts',
    'dist/ui/index.js',
    'dist/ui/index.d.ts',
    'dist/ui/mobile-adb.css',
    'dist/runtime/artifact.json',
    'dist/runtime/module.js',
    'dist/runtime/assets/styles.css',
  ]
) {
  if (!files.includes(required)) throw new Error(`@cordisx/plugin-mobile-adb is missing ${required}`)
}
const allowedTopLevel = [
  'package.json',
  'cordisx.plugin.json',
  'cordisx-package.json',
  'runtime-manifest.json',
  'README.md',
  'LICENSE',
  'CORDISX-INDEPENDENT-PLUGIN-EXCEPTION.md',
]
const leaked = files.filter(file =>
  !allowedTopLevel.includes(file)
  && !file.startsWith('dist/')
  && !file.startsWith('assets/')
)
if (leaked.length > 0) {
  throw new Error(`@cordisx/plugin-mobile-adb leaked non-allowlisted files: ${leaked.join(', ')}`)
}
console.log(`[cordisx] @cordisx/plugin-mobile-adb package allowlist verified: ${files.length} files`)
