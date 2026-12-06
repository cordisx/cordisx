type WriteLifetime = {
  active: number
  retirement?: Promise<boolean>
  uncertainAtRetirement?: boolean
  finishRetirement?: () => void
}

/** Shared by the owner session authority and bootstrap resource cleanup. */
export class ManagerRendererWriteLifetimes {
  private readonly renderers = new Map<string, WriteLifetime>()

  private state(rendererId: string): WriteLifetime {
    let state = this.renderers.get(rendererId)
    if (!state) {
      state = { active: 0 }
      this.renderers.set(rendererId, state)
    }
    return state
  }

  begin(rendererId: string): ((confirmedDocumentReplacement?: boolean) => void) | undefined {
    const state = this.state(rendererId)
    if (state.retirement) return undefined
    state.active++
    let finished = false
    return (confirmedDocumentReplacement = false) => {
      if (finished) return
      finished = true
      if (state.retirement && !confirmedDocumentReplacement) state.uncertainAtRetirement = true
      state.active--
      if (state.active === 0) state.finishRetirement?.()
    }
  }

  /** Wait for every active write. Only a definite owner-store receipt resolves a retiring document replacement. */
  retire(rendererId: string): Promise<boolean> {
    const state = this.state(rendererId)
    if (!state.retirement) {
      state.retirement = state.active === 0
        ? Promise.resolve(true)
        : new Promise(resolve => {
          state.finishRetirement = () => resolve(state.uncertainAtRetirement !== true)
        })
    }
    return state.retirement
  }
}
