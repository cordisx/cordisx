import { randomUUID } from 'node:crypto'
import type { AnswerQuestionV1, PendingQuestionV1 } from '../platform-question.js'
type Entry={thread:string;question:PendingQuestionV1;resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}
const obj=(v:unknown):Record<string,unknown>|undefined=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:undefined
const text=(v:unknown,max:number):v is string=>typeof v==='string'&&!!v.trim()&&v.length<=max
export class LocalUserQuestions {
  private readonly entries=new Map<string,Entry>()
  accept(params:unknown):Promise<unknown> {
    const p=obj(params)
    if(!p || !text(p.threadId,256) || !text(p.turnId,256)||!text(p.itemId,256)||p.isBlocking!==true || !Array.isArray(p.questions)
      || !p.questions.length || p.questions.length>16 || this.entries.size>=64)throw Error('Unsupported runtime question')
    const ids=new Set<string>()
    const questions=p.questions.map(raw=>{
      const q=obj(raw)
      if(!q||!text(q.id,256)||ids.has(q.id)||!text(q.question,2048)||q.isSecret===true||!Array.isArray(q.options)||!q.options.length||q.options.length>32)throw Error('Unsupported runtime question')
      ids.add(q.id)
      const choices=q.options.map(option=>{
        const label=obj(option)?.label
        if(!text(label,256))throw Error('Invalid question option')
        return label
      })
      if(new Set(choices).size!==choices.length)throw Error('Ambiguous question options')
      return {id:q.id,prompt:q.question,choices}
    })
    const thread=p.threadId,turnId=p.turnId,requestKey=randomUUID()
    const question:PendingQuestionV1={contract:'cordisx.platform-question/v1',schemaVersion:1,requestKey,turnId,questions}
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.close(requestKey),600_000)
      this.entries.set(requestKey,{thread,question,resolve,reject,timer})
    })
  }
  forThread(thread:string) {return [...this.entries.values()].filter(e=>e.thread===thread).map(e=>e.question)}
  answer(input:AnswerQuestionV1,beforeEffect?:()=>boolean) {
    const e=this.entries.get(input.requestKey)
    if(!e || e.thread!==input.session.remoteSessionId || e.question.turnId!==input.turnId || beforeEffect && !beforeEffect())return false
    if(input.answers.length!==e.question.questions.length)return false
    const answers:Record<string,{answers:string[]}>=Object.create(null)
    for(const q of e.question.questions) {
      const a=input.answers.find(v=>v.questionId===q.id),choice=a&&q.choices[a.option]
      if(choice===undefined)return false
      answers[q.id]={answers:[choice]}
    }
    this.entries.delete(input.requestKey)
    clearTimeout(e.timer)
    e.resolve({answers})
    return true
  }
  retire(thread?:string,turn?:string) {
    for(const [key,entry] of this.entries)if(thread===undefined || entry.thread===thread&&entry.question.turnId===turn)this.close(key)
  }
  private close(key:string) {
    const e=this.entries.get(key)
    if(!e)return
    this.entries.delete(key)
    clearTimeout(e.timer)
    e.reject(Error('Runtime question is no longer active'))
  }
}
