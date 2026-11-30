import { codexTurn } from './agent-bridge-codex-history.js'
import type { NativeBridgeMethod } from './native-submission-control-server.js'

type TurnState = 'active' | 'completed' | 'failed' | 'unknown'
type Reader = { nativeRequest(method: NativeBridgeMethod, params: Readonly<Record<string, unknown>>): Promise<unknown> }
async function bounded<T>(value: Promise<T>, timeout: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      value,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('NATIVE_TIMEOUT')), timeout)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Read and interrupt only the explicitly named turn on its existing native connection. */
export class NativeExactTurnControl {
  constructor(
    private readonly native: Reader,
    private readonly pause: () => Promise<void> = () => new Promise(resolve => setTimeout(resolve, 250)),
    private readonly attempts = 40,
    private readonly observedTurn?: (
      threadId: string,
      turnId?: string,
    ) => { turnId: string; status: string } | undefined,
  ) {}

  private async turn(sessionId: string, turnId: string, timeout: number) {
    try {
      const value = await bounded(codexTurn(this.native, sessionId, turnId), timeout)
      if (value?.id === turnId && typeof value.status === 'string') return value
    } catch { /* Use only exact, current-connection evidence when native history is unavailable. */ }
    const observed = this.observedTurn?.(sessionId, turnId)
    return observed?.turnId === turnId ? { id: observed.turnId, status: observed.status } : undefined
  }

  async turnState(sessionId: string, turnId: string): Promise<TurnState> {
    try {
      const turn = await this.turn(sessionId, turnId, 3_000)
      if (turn?.id !== turnId) return 'unknown'
      if (turn.status === 'inProgress' || turn.status === 'running') return 'active'
      if (turn.status === 'completed') return 'completed'
      if (turn.status === 'failed' || turn.status === 'interrupted') return 'failed'
      return 'unknown'
    } catch {
      return 'unknown'
    }
  }

  async interruptExact(sessionId: string, turnId: string): Promise<'interrupted' | 'already-completed' | 'uncertain'>
  async interruptExact(
    sessionId: string,
    turnId: string,
    beforeEffect: () => Promise<boolean>,
  ): Promise<'interrupted' | 'already-completed' | 'uncertain' | 'authority-changed'>
  async interruptExact(
    sessionId: string,
    turnId: string,
    beforeEffect?: () => Promise<boolean>,
  ): Promise<'interrupted' | 'already-completed' | 'uncertain' | 'authority-changed'> {
    const before = await this.turnState(sessionId, turnId)
    if (before === 'completed') return 'already-completed'
    if (before !== 'active') return 'uncertain'
    if (beforeEffect) {
      try {
        if (!await beforeEffect()) return 'authority-changed'
      } catch {
        return 'authority-changed'
      }
    }
    try {
      await bounded(this.native.nativeRequest('turn/interrupt', { threadId: sessionId, turnId }), 5_000)
    } catch {
      return 'uncertain'
    }
    const deadline = Date.now() + 10_000
    for (let i = 0; i < this.attempts && Date.now() < deadline; i++) {
      let turn: Awaited<ReturnType<typeof codexTurn>>
      try {
        turn = await this.turn(sessionId, turnId, Math.max(1, Math.min(3_000, deadline - Date.now())))
      } catch {
        return 'uncertain'
      }
      if (turn?.id !== turnId) return 'uncertain'
      if (turn.status === 'interrupted') return 'interrupted'
      if (turn.status === 'completed') return 'already-completed'
      if (turn.status !== 'inProgress' && turn.status !== 'running') return 'uncertain'
      if (i + 1 < this.attempts) await this.pause()
    }
    return 'uncertain'
  }
}
