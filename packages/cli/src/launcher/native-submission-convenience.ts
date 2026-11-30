import {
  type NativeSubmissionActivation,
  type NativeSubmissionCatalogOptions,
  type NativeSubmissionComposition,
  prepareNativeSubmissionBootstrap,
} from './native-submission-composition.js'

export async function createNativeSubmissionComposition(
  activation: NativeSubmissionActivation,
  desktopExecutable: string,
  codexHome: string,
  options: NativeSubmissionCatalogOptions & Readonly<{ cacheDirectory?: string }> = {},
): Promise<NativeSubmissionComposition> {
  const bootstrap = await prepareNativeSubmissionBootstrap(desktopExecutable, {
    ...(options.cacheDirectory === undefined ? {} : { cacheDirectory: options.cacheDirectory }),
    ...(options.nativeDiscoveryEnvironment === undefined ? {} : { environment: options.nativeDiscoveryEnvironment }),
    ...(options.remoteTerminalProvider === undefined ? {} : { remoteTerminalProvider: options.remoteTerminalProvider }),
  })
  try {
    return await bootstrap.complete(activation, codexHome, options)
  } catch (error) {
    await bootstrap.close()
    throw error
  }
}
