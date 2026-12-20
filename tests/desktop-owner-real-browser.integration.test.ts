import { it } from 'vitest'
import { chrome, exerciseDesktopOwner } from './suites/desktop-owner-real-browser.js'

it.skipIf(chrome === undefined)(
  'shares one Desktop owner between a real CDP document and two standalone Manager pages',
  async () => await exerciseDesktopOwner(),
  120_000,
)

it.skipIf(chrome === undefined || process.platform !== 'darwin' && process.platform !== 'linux')(
  'projects a proven configured archive into two Desktop Manager pages',
  async () => await exerciseDesktopOwner(undefined, false, false, false, false, true),
  180_000,
)

it.skipIf(chrome === undefined || process.platform !== 'darwin' && process.platform !== 'linux')(
  'saves a configured archive setting and synchronizes two Desktop Manager pages',
  async () => await exerciseDesktopOwner(undefined, false, false, true, false, true, false, true),
  180_000,
)
