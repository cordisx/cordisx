import { openManagerBrowser } from './manager-command.js'
import { serviceWebEntry, serviceWebLink } from './manager-supervisor.js'

/** Open the service-owned Web client without starting a second gateway. */
export async function runWebCommand(args: readonly string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: cordisx web [open] [--profile <id>] [--print-url]')
    console.log('Open CordisX Web for a running service; --print-url prints a private one-time link.')
    return
  }
  let offset = 0
  if (args[0] === 'open') offset = 1
  let profile: string | undefined
  let printUrl = false
  for (let index = offset; index < args.length; index++) {
    if (args[index] === '--profile' && profile === undefined && args[index + 1]) profile = args[++index]
    else if (args[index] === '--print-url' && !printUrl) printUrl = true
    else throw new Error('INVALID_WEB_ARGUMENTS')
  }
  if (printUrl) {
    const link = await serviceWebLink(profile)
    console.log(`Private one-time CordisX Web URL (share only with the device being authorized): ${link}`)
    return
  }
  await openManagerBrowser(await serviceWebEntry(profile))
  console.log('Requested the default browser to open CordisX Web.')
}
