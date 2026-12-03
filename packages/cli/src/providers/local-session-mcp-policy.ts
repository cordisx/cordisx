import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { type CordisXCreationSettingsV1, type HostMcpReviewEntry, validCreationSettings } from '../platform-creation-settings.js'
import type { CodexAppServerRpc } from './codex-app-server.js'
import { configuredServers, confirmedToolRestrictions } from './local-creation-settings.js'

const prefix='cordisx_restricted_v1_'
type Policy = {
  version:1; marker:string; provider:string; cwd:string; settings:CordisXCreationSettingsV1
  baseline: {name:string;tools:string[]}[]
}
type Metadata = { id?:unknown; threadSource?:unknown; modelProvider?:unknown; cwd?:unknown }
const unavailable=()=>Error('The session MCP policy cannot be verified')

async function durableCreate(file:string,value:unknown) {
  const directory=path.dirname(file)
  await mkdir(directory,{recursive:true,mode:0o700})
  const temp=file+'.'+randomUUID()+'.tmp'
  const fd=await open(temp,'wx',0o600)
  try {
    try {await fd.writeFile(JSON.stringify(value));await fd.sync()} finally {await fd.close()}
    await link(temp,file)
    const parent=await open(directory,'r')
    try {await parent.sync()} finally {await parent.close()}
  } finally {await unlink(temp).catch(()=>{})}
}
async function readOptional(file:string):Promise<unknown> {
  try{return JSON.parse(await readFile(file,'utf8'))}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw e}
}
export class SessionMcpPolicies {
  private readonly dir:string
  constructor(home:string,private readonly provider:string){this.dir=path.join(home,'cordisx-session-mcp.v1')}
  private binding(threadId:string) {
    return path.join(this.dir,createHash('sha256').update(JSON.stringify([this.provider,threadId])).digest('hex')+'.json')
  }
  async prepare(cwd:string,settings:CordisXCreationSettingsV1,disabled:readonly string[],catalog:readonly HostMcpReviewEntry[]) {
    if(!settings.disableMcp && !settings.disableTools)return
    const marker=prefix+randomUUID().replaceAll('-','')
    const policy:Policy={version:1,marker,provider:this.provider,cwd,settings:{contract:'cordisx.platform-creation-settings/v1',schemaVersion:1,
      ...(disabled.length?{disableMcp:[...disabled]}:{}),...(settings.disableTools?{disableTools:settings.disableTools}:{})},
      baseline:catalog.filter(s=>settings.disableTools?.some(rule=>rule.server===s.name)).map(s=>({name:s.name,tools:[...s.tools]}))}
    if(!validCreationSettings(policy.settings))throw unavailable()
    await durableCreate(path.join(this.dir,marker+'.json'),policy)
    return marker
  }
  async bind(thread:Metadata,marker:string,cwd:string) {
    if(typeof thread.id!=='string'||!thread.id||thread.threadSource!==marker||thread.cwd!==cwd)throw unavailable()
    await durableCreate(this.binding(thread.id),{version:1,provider:this.provider,threadId:thread.id,marker})
  }
  async read(threadId:string,rpc:CodexAppServerRpc,sourceProvider:string):Promise<Policy|undefined> {
    const bound=await readOptional(this.binding(threadId)) as {version?:unknown;marker?:unknown;provider?:unknown;threadId?:unknown}|undefined
    if(!rpc.persistedThreadSource && bound===undefined)return
    const {thread}=await rpc.request<{thread?:Metadata}>('thread/read',{threadId,includeTurns:false})
    if(thread?.id!==threadId || thread.modelProvider!==sourceProvider || typeof thread.cwd!=='string')throw unavailable()
    const marker=thread.threadSource
    if(bound===undefined && !(typeof marker==='string'&&marker.startsWith(prefix)))return
    if(!bound || bound.version!==1 || bound.provider!==this.provider || bound.threadId!==threadId || bound.marker!==marker
      || typeof marker!=='string' || !/^cordisx_restricted_v1_[0-9a-f]{32}$/u.test(marker))throw unavailable()
    const policy=await readOptional(path.join(this.dir,marker+'.json')) as Policy|undefined
    if(!policy || policy.version!==1 || policy.marker!==marker || policy.provider!==this.provider || policy.cwd!==thread.cwd
      || !validCreationSettings(policy.settings)||!Array.isArray(policy.baseline)
      || !policy.baseline.every(b=>b&&typeof b.name==='string'&&Array.isArray(b.tools)&&b.tools.every(t=>typeof t==='string')))throw unavailable()
    return policy
  }
  async enforced(rpc:CodexAppServerRpc,threadId:string,policy:Policy) {
    const current=await configuredServers(rpc,threadId)
    const disabled=policy.settings.disableMcp
    return (Array.isArray(disabled)?disabled:[]).every(name=>current.some(s=>s.name===name&&s.disabled))
      && confirmedToolRestrictions(policy.settings,policy.baseline.map(b=>({...b,transport:'unknown',connected:true,disabled:false,catalogComplete:true})),current)
  }
}
