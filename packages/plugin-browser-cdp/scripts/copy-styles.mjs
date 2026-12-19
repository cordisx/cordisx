import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(packageRoot, 'src/ui/browser-cdp.css')
const addressBannerSource = path.join(packageRoot, 'src/ui/browser-cdp-address-banner.css')
const settingsSource = path.join(packageRoot, 'src/ui/browser-cdp-settings.css')
const sidebarSource = path.join(packageRoot, 'src/ui/browser-cdp-sidebar.css')
const streamPopoverSource = path.join(packageRoot, 'src/ui/browser-cdp-stream-popover.css')
const reviewPopoverSource = path.join(packageRoot, 'src/ui/browser-cdp-review-popover.css')
const overlaySource = path.resolve(packageRoot, '../cli/src/pane-effects/ui/pane-action-overlay.css')
const targetDir = path.join(packageRoot, 'dist/ui')
mkdirSync(targetDir, { recursive: true })
const combined = [
  readFileSync(source, 'utf8'),
  readFileSync(addressBannerSource, 'utf8'),
  readFileSync(settingsSource, 'utf8'),
  readFileSync(sidebarSource, 'utf8'),
  readFileSync(streamPopoverSource, 'utf8'),
  readFileSync(reviewPopoverSource, 'utf8'),
  readFileSync(overlaySource, 'utf8'),
].join('\n\n')
writeFileSync(path.join(targetDir, 'browser-cdp.css'), combined, 'utf8')
