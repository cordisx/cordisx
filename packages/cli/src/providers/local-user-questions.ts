import { randomUUID } from 'node:crypto'
import type { AnswerQuestionV1, PendingQuestionV1 } from '../platform-question.js'
type Entry = {
  wireId: string | number
  thread: string
  question: PendingQuestionV1
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}
const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined
const text = (v: unknown, max: number): v is string => typeof v === 'string' && !!v.trim() && v.length <= max
export class LocalUserQuestions {
  private readonly entries = new Map<string, Entry>()
  accept(params: unknown, wireId?: string | number): Promise<unknown> {
    const p = obj(params)
    if (
      !p || wireId === undefined || !text(p.threadId, 256) || !text(p.turnId, 256) || !text(p.itemId, 256)
      || typeof p.isBlocking !== 'boolean' || !Array.isArray(p.questions)
      || !p.questions.length || p.questions.length > 16 || this.entries.size >= 64
    ) throw Error('Unsupported runtime question')
    const ids = new Set<string>()
    const questions = p.questions.map(raw => {
      const q = obj(raw)
      if (
        !q || !text(q.id, 256) || ids.has(q.id) || !text(q.question, 2048)
        || q.options != null && (!Array.isArray(q.options) || q.options.length > 32)
      ) throw Error('Unsupported runtime question')
      ids.add(q.id)
      if (q.isSecret === true) return { id: q.id, prompt: '', choices: [], mode: 'unsupported-secret' as const }
      const choices = (Array.isArray(q.options) ? q.options : []).map(option => {
        const label = obj(option)?.label
        if (!text(label, 256)) throw Error('Invalid question option')
        return label
      })
      if (new Set(choices).size !== choices.length) throw Error('Ambiguous question options')
      return {
        id: q.id,
        prompt: q.question,
        choices,
        mode: !choices.length ? 'text' as const : q.isOther === true ? 'custom-choice' as const : 'choice' as const,
      }
    })
    const thread = p.threadId, turnId = p.turnId, requestKey = randomUUID()
    const question: PendingQuestionV1 = {
      contract: 'cordisx.platform-question/v1',
      schemaVersion: 1,
      requestKey,
      turnId,
      questions,
      blocking: p.isBlocking,
    }
    if ([...this.entries.values()].some(e => e.wireId === wireId)) throw Error('Duplicate runtime question')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(requestKey), 600_000)
      this.entries.set(requestKey, { wireId, thread, question, resolve, reject, timer })
    })
  }
  forThread(thread: string) {
    return [...this.entries.values()].filter(e => e.thread === thread).map(e => e.question)
  }
  answer(input: AnswerQuestionV1, beforeEffect?: () => boolean) {
    const e = this.entries.get(input.requestKey)
    if (
      !e || e.thread !== input.session.remoteSessionId || e.question.turnId !== input.turnId
      || beforeEffect && !beforeEffect()
    ) return false
    if (input.answers.length !== e.question.questions.length) return false
    const answers: Record<string, { answers: string[] }> = Object.create(null)
    for (const q of e.question.questions) {
      const a = input.answers.find(v => v.questionId === q.id)
      if (!a) return false
      if ('skip' in a) answers[q.id] = { answers: [] }
      else if ('option' in a && q.choices[a.option] !== undefined) answers[q.id] = { answers: [q.choices[a.option]!] }
      else if ('text' in a && (q.mode === 'text' || q.mode === 'custom-choice')) answers[q.id] = { answers: [a.text] }
      else return false
    }
    this.entries.delete(input.requestKey)
    clearTimeout(e.timer)
    e.resolve({ answers })
    return true
  }
  resolved(thread: string, wireId: unknown) {
    for (const [key, entry] of this.entries) if (entry.thread === thread && entry.wireId === wireId) this.close(key)
  }
  retire(thread?: string, turn?: string) {
    for (const [key, entry] of this.entries) {
      if (thread === undefined || entry.thread === thread && entry.question.turnId === turn) this.close(key)
    }
  }
  private close(key: string) {
    const e = this.entries.get(key)
    if (!e) return
    this.entries.delete(key)
    clearTimeout(e.timer)
    e.reject(Error('Runtime question is no longer active'))
  }
}
