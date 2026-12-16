import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(packageRoot, 'src/ui/browser-cdp.css')
const overlaySource = path.resolve(packageRoot, '../cli/src/pane-effects/ui/pane-action-overlay.css')
const targetDir = path.join(packageRoot, 'dist/ui')
mkdirSync(targetDir, { recursive: true })
const combined = [readFileSync(source, 'utf8'), readFileSync(overlaySource, 'utf8')].join('\n\n')
writeFileSync(path.join(targetDir, 'browser-cdp.css'), combined, 'utf8')
