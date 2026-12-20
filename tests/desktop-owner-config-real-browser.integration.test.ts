import { it } from 'vitest'
import { chrome, exerciseDesktopOwner } from './suites/desktop-owner-real-browser.js'

it.skipIf(chrome === undefined || process.platform !== 'darwin' && process.platform !== 'linux')(
  'projects a redacted Desktop plugin configuration into two Manager pages',
  async () => await exerciseDesktopOwner(undefined, false, true),
  120_000,
)

it.skipIf(chrome === undefined || process.platform !== 'darwin' && process.platform !== 'linux')(
  'synchronizes a proven Desktop package field while preserving another Manager draft',
  async () => await exerciseDesktopOwner(undefined, false, true, true),
  120_000,
)

it.skipIf(chrome === undefined || process.platform !== 'darwin' && process.platform !== 'linux')(
  'preserves an owner-held private field while two Manager pages adopt an ordinary setting',
  async () => await exerciseDesktopOwner(undefined, false, true, true, false, false, true),
  120_000,
)

it.skipIf(chrome === undefined || process.platform !== 'darwin' && process.platform !== 'linux')(
  'preserves a proven Desktop package configuration across lifecycle changes and new Manager admission',
  async () => await exerciseDesktopOwner(undefined, false, true, true, true),
  180_000,
)

const channelArchive = process.env.CORDISX_CHANNEL_ENTRY_FIXTURE
const channelFixtureAvailable = chrome !== undefined && channelArchive !== undefined
  && (process.platform === 'darwin' || process.platform === 'linux')
it.skipIf(!channelFixtureAvailable)(
  'isolates an unsupported Desktop package while keeping configured pages and Channel available',
  async () => await exerciseDesktopOwner(channelArchive, false, false, false, false, true),
  180_000,
)

it.skipIf(!channelFixtureAvailable)(
  'projects a configured Channel from the Desktop owner into two Manager pages',
  async () => await exerciseDesktopOwner(channelArchive),
  180_000,
)

it.skipIf(!channelFixtureAvailable)(
  'keeps a Desktop owner Channel review local to the selected Manager page',
  async () => await exerciseDesktopOwner(channelArchive, true),
  180_000,
)

it.skipIf(!channelFixtureAvailable)(
  'keeps the configured Channel available through a multi-Manager Desktop configuration handoff',
  async () => await exerciseDesktopOwner(channelArchive, false, true, true),
  180_000,
)
