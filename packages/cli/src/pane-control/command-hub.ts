import { randomBytes } from 'node:crypto'
import {
  PANE_CONTROL_SCHEMA_VERSION,
  type PaneCommandDispatchResponse,
  type PaneControlCommand,
  type PaneControlCommandInput,
  type PaneStateItem,
  type PaneStateQueryResponse,
  type PaneStateSnapshot,
  type PaneStateSyncInput,
} from './contracts.js'

export interface PaneCommandSubscriber {
  readonly clientId: string
  readonly accountId: string
  readonly isAdmin: boolean
  readonly conversationId?: string
  readonly sendCommand: (command: PaneControlCommand) => boolean
  readonly close: () => void
}

export interface PaneCommandHubOptions {
  readonly maxHistory?: number
  readonly maxClients?: number
  readonly maxSnapshots?: number
  readonly stateTtlMs?: number
  readonly now?: () => number
}

interface StoredHistoryEntry {
  readonly command: PaneControlCommand
  readonly issuerAccountId: string
  readonly issuerIsAdmin: boolean
  readonly targetAccountId?: string
}

interface StoredSnapshotEntry {
  readonly snapshot: PaneStateSnapshot
  readonly expiresAtMs: number
}

const DEFAULT_MAX_HISTORY = 100
const DEFAULT_MAX_CLIENTS = 128
const DEFAULT_MAX_SNAPSHOTS = 128
const DEFAULT_STATE_TTL_MS = 10 * 60_000

/**
 * In-memory real-time command bus and conversation-scoped pane state mirror
 * powering `/api/pane-control/stream`, `/api/pane-control/commands`, and `/api/pane-control/state`.
 */
export class PaneCommandHub {
  private readonly maxHistory: number
  private readonly maxClients: number
  private readonly maxSnapshots: number
  private readonly stateTtlMs: number
  private readonly now: () => number
  private readonly history: StoredHistoryEntry[] = []
  private readonly subscribers = new Map<string, PaneCommandSubscriber>()
  private readonly snapshots = new Map<string, StoredSnapshotEntry>()
  private closed = false

  constructor(options: PaneCommandHubOptions = {}) {
    this.maxHistory = Math.max(1, options.maxHistory ?? DEFAULT_MAX_HISTORY)
    this.maxClients = Math.max(1, options.maxClients ?? DEFAULT_MAX_CLIENTS)
    this.maxSnapshots = Math.max(1, options.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS)
    this.stateTtlMs = Math.max(1_000, options.stateTtlMs ?? DEFAULT_STATE_TTL_MS)
    this.now = options.now ?? (() => Date.now())
  }

  get clientCount(): number {
    return this.subscribers.size
  }

  subscribe(input: {
    readonly clientId?: string
    readonly accountId: string
    readonly isAdmin: boolean
    readonly conversationId?: string
    readonly sendCommand: (command: PaneControlCommand) => boolean
    readonly close: () => void
  }): { readonly clientId: string; readonly unsubscribe: () => void } {
    if (this.closed) {
      throw new Error('PANE_COMMAND_HUB_CLOSED')
    }
    const clientId = input.clientId?.trim() || `pcli_${randomBytes(6).toString('hex')}`
    const existing = this.subscribers.get(clientId)
    if (existing) {
      this.subscribers.delete(clientId)
      try {
        existing.close()
      } catch {
        // Ignore close errors when replacing a stale client stream.
      }
    }
    while (this.subscribers.size >= this.maxClients) {
      const oldestKey = this.subscribers.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.subscribers.get(oldestKey)
      this.subscribers.delete(oldestKey)
      try {
        oldest?.close()
      } catch {
        // Ignore stale close errors on eviction.
      }
    }
    const subscriber: PaneCommandSubscriber = {
      clientId,
      accountId: input.accountId,
      isAdmin: input.isAdmin,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      sendCommand: input.sendCommand,
      close: input.close,
    }
    this.subscribers.set(clientId, subscriber)
    return {
      clientId,
      unsubscribe: () => {
        if (this.subscribers.get(clientId) === subscriber) {
          this.subscribers.delete(clientId)
        }
      },
    }
  }

  dispatch(
    input: PaneControlCommandInput,
    issuer: {
      readonly accountId: string
      readonly isAdmin: boolean
      readonly displayName?: string
    },
  ): PaneCommandDispatchResponse {
    const commandId = `pcmd_${randomBytes(6).toString('hex')}`
    const ts = new Date(this.now()).toISOString()
    const command: PaneControlCommand = {
      schemaVersion: PANE_CONTROL_SCHEMA_VERSION,
      commandId,
      ts,
      action: input.action,
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
      ...(input.paneId !== undefined ? { paneId: input.paneId } : {}),
      ...(input.type !== undefined ? { type: input.type } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.targetNodeId !== undefined ? { targetNodeId: input.targetNodeId } : {}),
      ...(input.params !== undefined ? { params: input.params } : {}),
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.pin !== undefined ? { pin: input.pin } : {}),
      issuedBy: {
        accountId: issuer.accountId,
        ...(issuer.displayName ? { displayName: issuer.displayName } : {}),
      },
    }

    const effectiveTargetAccountId = issuer.isAdmin ? input.targetAccountId : issuer.accountId
    const entry: StoredHistoryEntry = {
      command,
      issuerAccountId: issuer.accountId,
      issuerIsAdmin: issuer.isAdmin,
      ...(effectiveTargetAccountId ? { targetAccountId: effectiveTargetAccountId } : {}),
    }
    this.history.push(entry)
    while (this.history.length > this.maxHistory) {
      this.history.shift()
    }

    let deliveredClients = 0
    const deadClients: string[] = []
    for (const [id, subscriber] of this.subscribers.entries()) {
      if (!this.canSubscriberReceive(subscriber, entry)) continue
      try {
        if (subscriber.sendCommand(command)) {
          deliveredClients += 1
        } else {
          deadClients.push(id)
        }
      } catch {
        deadClients.push(id)
      }
    }
    for (const deadId of deadClients) {
      this.subscribers.delete(deadId)
    }

    return {
      schemaVersion: PANE_CONTROL_SCHEMA_VERSION,
      ok: true,
      commandId,
      deliveredClients,
      command,
    }
  }

  listRecentCommands(options: {
    readonly accountId: string
    readonly isAdmin: boolean
    readonly sinceCommandId?: string
    readonly conversationId?: string
    readonly limit?: number
  }): readonly PaneControlCommand[] {
    let startIndex = 0
    if (options.sinceCommandId) {
      const idx = this.history.findIndex(item => item.command.commandId === options.sinceCommandId)
      if (idx >= 0) {
        startIndex = idx + 1
      }
    }
    const matched: PaneControlCommand[] = []
    const pseudoSubscriber: PaneCommandSubscriber = {
      clientId: '',
      accountId: options.accountId,
      isAdmin: options.isAdmin,
      ...(options.conversationId ? { conversationId: options.conversationId } : {}),
      sendCommand: () => true,
      close: () => {},
    }
    for (let i = startIndex; i < this.history.length; i += 1) {
      const item = this.history[i]!
      if (!this.canSubscriberReceive(pseudoSubscriber, item)) continue
      matched.push(item.command)
    }
    const maxItems = options.limit !== undefined ? Math.max(0, options.limit) : matched.length
    return matched.slice(-maxItems)
  }

  syncState(
    input: PaneStateSyncInput,
    reporter: { readonly accountId: string; readonly isAdmin: boolean },
  ): PaneStateSnapshot {
    this.pruneExpiredSnapshots()
    const clientId = input.clientId?.trim() || 'default'
    const key = `${reporter.accountId}:${clientId}`
    const nowMs = this.now()
    const snapshot: PaneStateSnapshot = {
      clientId,
      accountId: reporter.accountId,
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
      ...(input.activePaneId !== undefined ? { activePaneId: input.activePaneId } : {}),
      ...(input.dockOpen !== undefined ? { dockOpen: input.dockOpen } : {}),
      panes: input.panes.map(pane => ({
        ...pane,
        ...(pane.conversationId === undefined && input.conversationId !== undefined && pane.scope !== 'global'
          ? { conversationId: input.conversationId }
          : {}),
      })),
      updatedAt: new Date(nowMs).toISOString(),
    }

    this.snapshots.delete(key)
    this.snapshots.set(key, {
      snapshot,
      expiresAtMs: nowMs + this.stateTtlMs,
    })
    while (this.snapshots.size > this.maxSnapshots) {
      const oldest = this.snapshots.keys().next().value
      if (oldest === undefined) break
      this.snapshots.delete(oldest)
    }
    return snapshot
  }

  queryState(options: {
    readonly accountId: string
    readonly isAdmin: boolean
    readonly conversationId?: string
  }): PaneStateQueryResponse {
    this.pruneExpiredSnapshots()
    const visibleSnapshots: PaneStateSnapshot[] = []
    for (const entry of this.snapshots.values()) {
      const snap = entry.snapshot
      if (!options.isAdmin && snap.accountId !== options.accountId) continue
      if (options.conversationId) {
        const filteredPanes = snap.panes.filter(
          pane =>
            pane.scope === 'global'
            || pane.pinned === true
            || pane.conversationId === options.conversationId
            || (pane.conversationId === undefined && snap.conversationId === options.conversationId),
        )
        const matchesSnapshotConv = snap.conversationId === options.conversationId
        if (!matchesSnapshotConv && filteredPanes.length === 0) continue
        visibleSnapshots.push({
          ...snap,
          panes: filteredPanes,
        })
      } else {
        visibleSnapshots.push(snap)
      }
    }

    const mergedByPaneId = new Map<string, PaneStateItem>()
    for (const snap of visibleSnapshots) {
      for (const pane of snap.panes) {
        const isActive = pane.active ?? (snap.activePaneId !== undefined && snap.activePaneId === pane.paneId)
        mergedByPaneId.set(pane.paneId, {
          ...pane,
          active: isActive,
        })
      }
    }

    let connectedClients = 0
    for (const subscriber of this.subscribers.values()) {
      if (!options.isAdmin && subscriber.accountId !== options.accountId) continue
      if (
        options.conversationId && subscriber.conversationId && subscriber.conversationId !== options.conversationId
      ) {
        continue
      }
      connectedClients += 1
    }

    return {
      schemaVersion: PANE_CONTROL_SCHEMA_VERSION,
      ok: true,
      ...(options.conversationId !== undefined ? { conversationId: options.conversationId } : {}),
      connectedClients,
      panes: [...mergedByPaneId.values()],
      snapshots: visibleSnapshots,
    }
  }

  close(): void {
    this.closed = true
    for (const subscriber of this.subscribers.values()) {
      try {
        subscriber.close()
      } catch {
        // Ignore shutdown errors.
      }
    }
    this.subscribers.clear()
    this.snapshots.clear()
    this.history.length = 0
  }

  private pruneExpiredSnapshots(): void {
    const nowMs = this.now()
    for (const [key, entry] of this.snapshots.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        this.snapshots.delete(key)
      }
    }
  }

  private canSubscriberReceive(subscriber: PaneCommandSubscriber, entry: StoredHistoryEntry): boolean {
    if (entry.targetAccountId !== undefined) {
      if (subscriber.accountId !== entry.targetAccountId) return false
    } else if (!entry.issuerIsAdmin) {
      if (subscriber.accountId !== entry.issuerAccountId) return false
    }
    if (subscriber.conversationId && entry.command.conversationId) {
      if (subscriber.conversationId !== entry.command.conversationId) return false
    }
    return true
  }
}
