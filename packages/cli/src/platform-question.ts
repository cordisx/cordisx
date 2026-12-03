export interface PendingQuestionV1 {
  readonly contract: 'cordisx.platform-question/v1'
  readonly schemaVersion: 1
  readonly requestKey: string
  readonly turnId: string
  readonly blocking: boolean
  readonly questions: readonly {
    readonly id: string
    readonly prompt: string
    readonly choices: readonly string[]
    readonly mode: 'choice' | 'custom-choice' | 'text' | 'unsupported-secret'
  }[]
}
export type QuestionReplyV1 =
  & { readonly questionId: string }
  & ({ readonly option: number } | { readonly text: string } | { readonly skip: true })
export interface AnswerQuestionV1 {
  readonly action: 'answer-question-v1'
  readonly session: { readonly providerId: string; readonly remoteSessionId: string }
  readonly turnId: string
  readonly requestKey: string
  readonly answers: readonly QuestionReplyV1[]
}
export function validQuestionAnswer(value: unknown): value is AnswerQuestionV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const r = value as Record<string, unknown>, s = r.session as Record<string, unknown> | undefined
  const id = (x: unknown) => typeof x === 'string' && !!x.trim() && x.length <= 256
  return Object.keys(r).every(k => ['action', 'session', 'turnId', 'requestKey', 'answers'].includes(k))
    && !!s && Object.keys(s).length === 2 && id(s.providerId) && id(s.remoteSessionId)
    && r.action === 'answer-question-v1' && id(r.turnId) && id(r.requestKey)
    && Array.isArray(r.answers) && r.answers.length > 0 && r.answers.length <= 16
    && r.answers.every(a =>
      a && typeof a === 'object' && Object.keys(a).length === 2 && id(a.questionId) && (
        a.skip === true || typeof a.text === 'string' && !!a.text.trim() && a.text.length <= 4096
        || Number.isInteger(a.option) && a.option >= 0 && a.option < 32
      )
    )
    && new Set(r.answers.map(a => a.questionId)).size === r.answers.length
}
