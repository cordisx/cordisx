import path from 'node:path'
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk'
import { resolveClient } from '../cli/terminal-client-check.js'
import { type HomeMcpConfig, mcpServersForApp, type McpValue } from '../config/home-config-mcp.js'
import type { ChannelExternalRuntime } from './channel-external-records.js'

const cwdWrapper =
  `const {spawn}=require('node:child_process');const [cwd,command,...args]=process.argv.slice(1);process.chdir(cwd);const child=spawn(command,args,{env:process.env,stdio:'inherit'});child.on('error',()=>process.exit(1));child.on('exit',(code,signal)=>{if(signal){process.removeAllListeners(signal);process.kill(process.pid,signal)}else process.exit(code??1)});for(const signal of ['SIGTERM','SIGINT','SIGHUP'])process.on(signal,()=>child.kill(signal));`

function value(item: McpValue, env: NodeJS.ProcessEnv): string {
  if (typeof item === 'string') return item
  const resolved = env[item.env]
  if (!resolved) throw new Error('ACP_MCP_ENVIRONMENT_UNAVAILABLE')
  return resolved
}

/** Resolve only configured entries; credentials travel over the owned ACP connection. */
export async function channelAcpMcp(
  config: HomeMcpConfig | undefined,
  runtime: ChannelExternalRuntime,
  env: NodeJS.ProcessEnv,
  cwd: string,
  capabilities: Record<string, unknown>,
): Promise<AcpMcpServer[]> {
  const result: AcpMcpServer[] = []
  for (const [name, server] of Object.entries(mcpServersForApp(config, runtime))) {
    if (server.type === 'http') {
      if (capabilities.http !== true) throw new Error('ACP_MCP_HTTP_UNSUPPORTED')
      const url = value(server.url, env)
      try {
        if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error()
      } catch {
        throw new Error('ACP_MCP_URL_INVALID')
      }
      result.push({
        type: 'http',
        name,
        url,
        headers: Object.entries(server.headers ?? {}).map(([key, item]) => ({ name: key, value: value(item, env) })),
      })
      continue
    }
    const serverCwd = server.cwd ? path.resolve(cwd, server.cwd) : cwd
    const command = await resolveClient(server.command, serverCwd, env)
    if (!command) throw new Error('ACP_MCP_EXECUTABLE_UNAVAILABLE')
    const wrapped = server.cwd !== undefined
    result.push({
      name,
      command: wrapped ? process.execPath : command,
      args: wrapped ? ['-e', cwdWrapper, serverCwd, command, ...server.args ?? []] : [...server.args ?? []],
      env: Object.entries(server.env ?? {}).map(([key, item]) => ({ name: key, value: value(item, env) })),
    })
  }
  return result
}
