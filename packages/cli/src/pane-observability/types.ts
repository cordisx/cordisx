import type {
  PaneObservabilityConfig,
  PaneRecordingFps,
  PaneRecordingMode,
  PaneRecordingQuality,
} from '../config/layered-config-pane-observability.js'

export interface PaneActivityBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface PaneActivityEvent {
  readonly id: string
  readonly ts: string
  readonly conversationId?: string | undefined
  readonly paneId: string
  readonly paneType: string
  readonly targetNodeId?: string | undefined
  readonly action: string
  readonly summary: string
  readonly url?: string | undefined
  readonly targetLabel?: string | undefined
  readonly selector?: string | undefined
  readonly bounds?: PaneActivityBounds | undefined
  readonly recordingId?: string | undefined
  readonly accountId?: string | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

export interface PaneActivityEventInput {
  readonly conversationId?: string | null | undefined
  readonly paneId: string
  readonly paneType: string
  readonly targetNodeId?: string | undefined
  readonly action: string
  readonly summary: string
  readonly url?: string | undefined
  readonly targetLabel?: string | undefined
  readonly selector?: string | undefined
  readonly bounds?: PaneActivityBounds | undefined
  readonly recordingId?: string | undefined
  readonly accountId?: string | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
  readonly ts?: string | undefined
}

export interface PaneActivityQuery {
  readonly conversationId?: string | undefined
  readonly paneId?: string | undefined
  readonly paneType?: string | undefined
  readonly targetNodeId?: string | undefined
  readonly action?: string | undefined
  readonly since?: string | undefined
  readonly limit?: number | undefined
}

export interface PaneActivityQueryResult {
  readonly events: readonly PaneActivityEvent[]
  readonly total: number
  readonly sinceIso?: string | undefined
}

export interface PaneActivityPaneSummary {
  readonly paneId: string
  readonly paneType: string
  readonly eventCount: number
  readonly lastUrl?: string | undefined
  readonly actions: Readonly<Record<string, number>>
  readonly recentHighlights: readonly string[]
  readonly recordingIds: readonly string[]
}

export interface PaneActivitySummary {
  readonly conversationId?: string | undefined
  readonly sinceIso?: string | undefined
  readonly totalEvents: number
  readonly firstEventAt?: string | undefined
  readonly lastEventAt?: string | undefined
  readonly panes: readonly PaneActivityPaneSummary[]
  readonly reviewComments: readonly string[]
  readonly consoleErrors: readonly string[]
  readonly visitedUrls: readonly string[]
  readonly recordingIds: readonly string[]
  readonly narrative: string
  readonly markdown: string
}

export type PaneRecordingFormat = 'frames' | 'webm' | 'mp4'
export type PaneRecordingStatus = 'recording' | 'stopped'

export interface PaneRecordingManifest {
  readonly id: string
  readonly conversationId?: string | undefined
  readonly paneId: string
  readonly paneType: string
  readonly targetNodeId?: string | undefined
  readonly accountId?: string | undefined
  readonly status: PaneRecordingStatus
  readonly mode: PaneRecordingMode
  readonly fps: PaneRecordingFps
  readonly quality: PaneRecordingQuality
  readonly maxSegmentMinutes: number
  readonly startedAt: string
  readonly endedAt?: string | undefined
  readonly frameCount: number
  readonly totalBytes: number
  readonly format: PaneRecordingFormat
  readonly videoPath?: string | undefined
  readonly framesDir: string
  readonly muxedWithFfmpeg?: boolean | undefined
}

export interface StartPaneRecordingInput {
  readonly conversationId?: string | null | undefined
  readonly paneId: string
  readonly paneType: string
  readonly targetNodeId?: string | undefined
  readonly accountId?: string | undefined
  readonly mode?: PaneRecordingMode | undefined
  readonly fps?: PaneRecordingFps | undefined
  readonly quality?: PaneRecordingQuality | undefined
  readonly maxSegmentMinutes?: number | undefined
}

export interface AppendPaneRecordingFrameInput {
  readonly dataBase64?: string | undefined
  readonly data?: Buffer | undefined
  readonly mimeType?: string | undefined
  readonly format?: 'jpeg' | 'webp' | 'png' | 'webm' | 'mp4' | undefined
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly ts?: string | undefined
}

export interface PaneRecordingDetail {
  readonly manifest: PaneRecordingManifest
  readonly frames: readonly string[]
}

export interface PaneObservabilityStoragePaths {
  readonly baseDir: string
  readonly logsDir: string
  readonly recordingsDir: string
}

export interface PaneObservabilityStorageStats {
  readonly baseDir: string
  readonly logsDir: string
  readonly recordingsDir: string
  readonly logFileCount: number
  readonly logBytes: number
  readonly recordingCount: number
  readonly recordingBytes: number
  readonly totalBytes: number
}

export type { PaneObservabilityConfig }
