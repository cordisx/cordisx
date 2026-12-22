import { describe, expect, it } from 'vitest'
import { workspaceBasename } from '../packages/cli/src/local-history/types.js'

describe('workspaceBasename', () => {
  it('uses the repository name for Antigravity worktree directories', () => {
    expect(workspaceBasename('/Users/dev/.gemini/antigravity/worktrees/cordisxmono/pull_latest_code')).toBe(
      'cordisxmono',
    )
    expect(
      workspaceBasename('/Users/dev/.gemini/antigravity/worktrees/cordisxmono/pull_latest_code/'),
    ).toBe('cordisxmono')
  })

  it('keeps the leaf directory for UUID-scoped Antigravity swarm worktrees and subdirectories', () => {
    expect(
      workspaceBasename(
        '/Users/dev/.gemini/antigravity/worktrees/d6785294-4a13-4e7a-8e6e-54224c85fea9/swarm-worker',
      ),
    ).toBe('swarm-worker')
    expect(
      workspaceBasename(
        '/Users/dev/.gemini/antigravity/worktrees/cordisxmono/pull_latest_code/vendors/cordisx/cordisx',
      ),
    ).toBe('cordisx')
  })

  it('preserves Codex worktree and regular workspace basenames', () => {
    expect(workspaceBasename('/Users/dev/.codex/worktrees/48d3/miniapp-mono')).toBe('miniapp-mono')
    expect(workspaceBasename('/Volumes/SSD/projects/cordisxmono')).toBe('cordisxmono')
    expect(workspaceBasename('/')).toBeUndefined()
  })
})
