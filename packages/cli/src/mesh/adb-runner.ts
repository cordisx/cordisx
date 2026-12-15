import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface AdbCommandRunInput {
  readonly binary: string
  readonly argv: readonly string[]
  readonly timeoutMs: number
  readonly maxStdoutBytes: number
  readonly maxStderrBytes: number
  readonly signal?: AbortSignal
}

export interface AdbCommandRunResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stdoutBuffer?: Buffer
  readonly stderr: string
  readonly timedOut: boolean
  readonly truncated: boolean
  readonly spawnErrorCode?: string
  readonly spawnErrorMessage?: string
}

export type AdbCommandRunner = (input: AdbCommandRunInput) => Promise<AdbCommandRunResult>

/**
 * Resolve candidate `adb` binary paths in deterministic priority order:
 * explicit override -> `ADB_PATH` -> `CORDISX_ADB_BIN` -> PATH `adb` ->
 * macOS Android SDK -> Homebrew -> Linux Android SDK.
 */
export function resolveAdbBinaryCandidates(options: {
  readonly binaryPath?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly homeDir?: string | undefined
  readonly fileExists?: ((filePath: string) => boolean) | undefined
} = {}): readonly string[] {
  const env = options.env ?? process.env
  const home = options.homeDir ?? os.homedir()
  const checkExists = options.fileExists ?? existsSync

  if (options.binaryPath?.trim()) {
    return [options.binaryPath.trim()]
  }

  const candidates: string[] = []
  const addUnique = (val: string | undefined) => {
    const trimmed = val?.trim()
    if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed)
  }

  addUnique(env.ADB_PATH)
  addUnique(env.CORDISX_ADB_BIN)
  addUnique('adb')

  const wellKnown = [
    path.join(home, 'Library', 'Android', 'sdk', 'platform-tools', 'adb'),
    '/opt/homebrew/bin/adb',
    '/usr/local/bin/adb',
    path.join(home, 'Android', 'Sdk', 'platform-tools', 'adb'),
  ]
  for (const knownPath of wellKnown) {
    if (checkExists(knownPath)) {
      addUnique(knownPath)
    }
  }

  return candidates
}

/**
 * Safe default process runner using argv-array `spawn` with `shell: false`,
 * strict timeout termination, bounded stdout/stderr, and raw binary `stdoutBuffer`.
 */
export async function defaultAdbCommandRunner(input: AdbCommandRunInput): Promise<AdbCommandRunResult> {
  return await new Promise<AdbCommandRunResult>(resolve => {
    let settled = false
    let timedOut = false
    let truncated = false
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0

    const finish = (result: AdbCommandRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      input.signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(input.binary, [...input.argv], {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      resolve({
        exitCode: null,
        stdout: '',
        stdoutBuffer: Buffer.alloc(0),
        stderr: '',
        timedOut: false,
        truncated: false,
        spawnErrorCode: err?.code ?? 'SPAWN_FAILED',
        spawnErrorMessage: err?.message ?? String(error),
      })
      return
    }

    let killTimer: NodeJS.Timeout | undefined
    const terminateChild = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Already exited.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already exited.
        }
      }, 1_500)
      killTimer.unref?.()
    }

    const onAbort = () => {
      timedOut = true
      terminateChild()
    }
    input.signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      terminateChild()
    }, input.timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer | Uint8Array) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (stdoutBytes >= input.maxStdoutBytes) {
        truncated = true
        return
      }
      const remaining = input.maxStdoutBytes - stdoutBytes
      if (buf.byteLength > remaining) {
        stdoutChunks.push(buf.subarray(0, remaining))
        stdoutBytes += remaining
        truncated = true
      } else {
        stdoutChunks.push(buf)
        stdoutBytes += buf.byteLength
      }
    })

    child.stderr?.on('data', (chunk: Buffer | Uint8Array) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (stderrBytes >= input.maxStderrBytes) {
        truncated = true
        return
      }
      const remaining = input.maxStderrBytes - stderrBytes
      if (buf.byteLength > remaining) {
        stderrChunks.push(buf.subarray(0, remaining))
        stderrBytes += remaining
        truncated = true
      } else {
        stderrChunks.push(buf)
        stderrBytes += buf.byteLength
      }
    })

    child.once('error', error => {
      const err = error as NodeJS.ErrnoException
      const outBuf = Buffer.concat(stdoutChunks)
      finish({
        exitCode: null,
        stdout: outBuf.toString('utf8'),
        stdoutBuffer: outBuf,
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        truncated,
        spawnErrorCode: err?.code ?? 'SPAWN_ERROR',
        spawnErrorMessage: err?.message ?? String(error),
      })
    })

    child.once('close', exitCode => {
      const outBuf = Buffer.concat(stdoutChunks)
      finish({
        exitCode,
        stdout: outBuf.toString('utf8'),
        stdoutBuffer: outBuf,
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        truncated,
      })
    })
  })
}
