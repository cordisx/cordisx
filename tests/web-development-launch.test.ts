import { expect, it } from 'vitest'
import { parseCordisXCli } from '../packages/cli/src/cli/parse.js'
import { supervisorLaunchEnvironment } from '../packages/cli/src/cli/supervisor-selection.js'

it('requires an explicit new service-owner launch for a Web source config', () => {
  expect(parseCordisXCli(['start', '--mode', 'service', '--web-dev-config', './project.json']))
    .toMatchObject({ action: 'start', mode: 'service', webDevelopmentConfig: './project.json' })
  expect(() => parseCordisXCli(['start', '--web-dev-config', './project.json'])).toThrow()
  expect(() => parseCordisXCli(['restart', '--mode', 'service', '--web-dev-config', './project.json'])).toThrow()
  expect(() => parseCordisXCli(['dev', '--web-dev-config', './project.json'])).toThrow()
})

it('does not let an inherited environment claim source-development authority', () => {
  expect(supervisorLaunchEnvironment({
    CORDISX_WEB_DEVELOPMENT_CONFIG: '/synthetic/untrusted',
    CORDISX_SUPERVISOR_CLIENT: '1',
    ORDINARY_TEST_VALUE: 'preserved',
  })).toEqual({ ORDINARY_TEST_VALUE: 'preserved' })
})
