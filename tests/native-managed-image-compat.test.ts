import { expect, it } from 'vitest'
import type { NativeManagedGatewayConnection } from '../packages/cli/src/launcher/managed-service-native-connection.js'
import { nativeManagedDesktopFiles } from '../packages/cli/src/launcher/native-managed-desktop.js'

it('allows native image attempts for unknown and explicitly negative declarations', () => {
  const make = (providerId: string, support?: boolean) => ({
    providerId,
    connection: {
      service: { pluginId: providerId, serviceId: 'gateway', generation: 'one' },
      endpoint: { origin: 'http://127.0.0.1:12345', apiPath: '/v1', auth: { scheme: 'none' } },
      models: {
        generation: 'one',
        defaultAlias: 'alias',
        aliases: [{
          alias: 'alias',
          gatewayModelId: 'shared',
          ...(support === undefined ? {} : { supportsImageInput: support }),
        }],
      },
      cleanup: { authorityId: 'fixture' },
    } as NativeManagedGatewayConnection,
  })
  const modalities = (supports: (boolean | undefined)[]) => {
    const files = nativeManagedDesktopFiles(
      supports.map((value, index) => make(`provider-${index}`, value)),
      '/tmp/catalog',
    )
    return JSON.parse(files.catalogJson).models[0].input_modalities
  }
  expect(modalities([undefined])).toEqual(['text', 'image'])
  expect(modalities([true])).toEqual(['text', 'image'])
  expect(modalities([false])).toEqual(['text', 'image'])
  expect(modalities([undefined, false])).toEqual(['text', 'image'])
  expect(modalities([false, undefined])).toEqual(['text', 'image'])
  expect(modalities([true, false])).toEqual(['text', 'image'])
})
