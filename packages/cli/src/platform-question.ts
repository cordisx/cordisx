export interface PendingQuestionV1 {
  readonly contract:'cordisx.platform-question/v1'
  readonly schemaVersion:1
  readonly requestKey:string
  readonly turnId:string
  readonly questions:readonly {readonly id:string;readonly prompt:string;readonly choices:readonly string[]}[]
}
export interface AnswerQuestionV1 {
  readonly action:'answer-question-v1'
  readonly session:{readonly providerId:string;readonly remoteSessionId:string}
  readonly turnId:string
  readonly requestKey:string
  readonly answers:readonly {readonly questionId:string;readonly option:number}[]
}
export function validQuestionAnswer(value:unknown):value is AnswerQuestionV1 {
  if(!value || typeof value!=='object' || Array.isArray(value))return false
  const r=value as Record<string,unknown>
  const id=(x:unknown)=>typeof x==='string' && x.length>0 && x.length<=256
  return Object.keys(r).every(k=>['action','session','turnId','requestKey','answers'].includes(k))
    && r.action==='answer-question-v1' && id(r.turnId) && id(r.requestKey)
    && Array.isArray(r.answers) && r.answers.length>0 && r.answers.length<=16
    && r.answers.every(a=>a&&typeof a==='object' && Object.keys(a).every(k=>k==='questionId'||k==='option') && id(a.questionId) && Number.isInteger(a.option) && a.option>=0 && a.option<32)
    && new Set(r.answers.map(a=>a.questionId)).size===r.answers.length
}
