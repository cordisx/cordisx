import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(packageRoot, 'src/ui/desktop-cua.css')
const reviewPopoverSource = path.join(packageRoot, 'src/ui/desktop-cua-review-popover.css')
const overlaySource = path.resolve(packageRoot, '../cli/src/pane-effects/ui/pane-action-overlay.css')
const targetDir = path.join(packageRoot, 'dist/ui')
mkdirSync(targetDir, { recursive: true })
const combined = [
  readFileSync(source, 'utf8'),
  readFileSync(reviewPopoverSource, 'utf8'),
  readFileSync(overlaySource, 'utf8'),
].join('\n\n')
writeFileSync(path.join(targetDir, 'desktop-cua.css'), combined, 'utf8')
