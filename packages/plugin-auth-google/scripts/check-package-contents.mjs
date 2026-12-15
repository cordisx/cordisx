import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { npmPackItem } from '../../../scripts/npm-pack-report.mjs'

const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url))
const output = execFileSync(
  'npm',
  ['pack', '--dry-run', '--json', '--workspace=@cordisx/plugin-auth-google', '--ignore-scripts'],
  { cwd: repositoryRoot, encoding: 'utf8' },
)
const report = JSON.parse(output)
const files = npmPackItem(report, '@cordisx/plugin-auth-google').files?.map(file => file.path)
if (!Array.isArray(files)) throw new Error('npm pack did not report package contents')
for (
  const required of [
    'package.json',
    'cordisx.plugin.json',
    'README.md',
    'LICENSE',
    'CORDISX-INDEPENDENT-PLUGIN-EXCEPTION.md',
    'assets/google.svg',
    'dist/index.js',
    'dist/index.d.ts',
  ]
) {
  if (!files.includes(required)) throw new Error(`@cordisx/plugin-auth-google is missing ${required}`)
}
const allowedTopLevel = [
  'package.json',
  'cordisx.plugin.json',
  'README.md',
  'LICENSE',
  'CORDISX-INDEPENDENT-PLUGIN-EXCEPTION.md',
]
const leaked = files.filter(file =>
  !allowedTopLevel.includes(file)
  && !file.startsWith('dist/')
  && !file.startsWith('assets/')
)
if (leaked.length > 0) throw new Error(`@cordisx/plugin-auth-google leaked non-allowlisted files: ${leaked.join(', ')}`)
console.log(`[cordisx] @cordisx/plugin-auth-google package allowlist verified: ${files.length} files`)
