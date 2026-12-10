/**
 * One helper program (git, a CLI) run to its end: an argv, never a shell, bounded in time and in output, in a span.
 * Needs Bun. `timeoutMs` is a hang guard for such a helper, never a budget for an agent, LLM or Hermes run.
 */
import { SpanStatusCode } from '@opentelemetry/api'
import { accessSync, constants } from 'node:fs'
import { basename, resolve } from 'node:path'

import { withSpan } from './telemetry/span.ts'

export type RunProcessOptions = {
  /** past it the child is stopped and the result says `timedOut`; no default, so every call states its bound */
  readonly timeoutMs: number
  /** how long after SIGTERM the child gets SIGKILL; default 2000 */
  readonly graceMs?: number
  /** written to the child's stdin, which is then closed; without it the child reads nothing */
  readonly stdin?: string
  /** the working directory; default this process's */
  readonly cwd?: string
  /** the whole environment, nothing of this process's added to it; default this process's */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** past it the child is stopped and stdout holds what fit; default 5 MiB */
  readonly maxStdoutBytes?: number
  /** past it the child is stopped and stderr holds what fit; default 64 KiB */
  readonly maxStderrBytes?: number
}

export type ProcessResult = {
  /** null when a signal ended the child */
  readonly exitCode: number | null
  /** the signal that ended the child, as `SIGTERM`; null when it exited */
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  /** which stream went past its cap */
  readonly truncated: { readonly stdout: boolean; readonly stderr: boolean }
}

/** How long the pipes are read after the child has exited: a grandchild may hold them open for as long as it lives. */
const DRAIN_MS = 500

/** Reads a pipe as it fills, keeps up to `maxBytes` of it and calls `over` once when more arrives. */
function capture(stream: ReadableStream<Uint8Array>, maxBytes: number, over: () => void) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let room = maxBytes
  let truncated = false
  const ended = (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      // Past the cap the pipe is still read, so a child that handles SIGTERM is not stuck on a full one.
      if (truncated) continue
      truncated = value.byteLength > room
      text += decoder.decode(value.subarray(0, room), { stream: true })
      room -= value.byteLength
      if (truncated) over()
    }
    // A cut stream may end inside a character, which a flush would turn into a replacement character.
    if (!truncated) text += decoder.decode()
  })()
  return { ended, cancel: () => reader.cancel(), read: () => ({ text, truncated }) }
}

function start(argv: readonly string[], { cwd, env, stdin }: RunProcessOptions) {
  const executable = argv[0] ?? ''
  try {
    // A path is checked here: for one that cannot be executed Bun throws on one host and exits 127 on another.
    if (executable.includes('/')) accessSync(resolve(cwd ?? '.', executable), constants.X_OK)
    return Bun.spawn([...argv], {
      // Left out when unset: under exactOptionalPropertyTypes neither takes undefined.
      ...(cwd === undefined ? {} : { cwd }),
      ...(env === undefined ? {} : { env: { ...env } }),
      stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
      stdout: 'pipe',
      stderr: 'pipe',
    })
  } catch (cause) {
    // The message names the executable only; Bun's own error, the cause, holds its path and code and no argument.
    throw new Error(`cannot start ${executable}`, { cause })
  }
}

async function run(argv: readonly string[], options: RunProcessOptions): Promise<ProcessResult> {
  const {
    timeoutMs,
    graceMs = 2000,
    maxStdoutBytes = 5 * 1024 * 1024,
    maxStderrBytes = 64 * 1024,
  } = options
  const child = start(argv, options)

  let stopping = false
  let timedOut = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    if (stopping) return
    stopping = true
    child.kill('SIGTERM')
    killTimer = setTimeout(() => child.kill('SIGKILL'), graceMs)
  }

  const stdout = capture(child.stdout, maxStdoutBytes, stop)
  const stderr = capture(child.stderr, maxStderrBytes, stop)
  const pipes = Promise.all([stdout.ended, stderr.ended])
  const deadline = setTimeout(() => {
    timedOut = true
    stop()
  }, timeoutMs)

  let drain: ReturnType<typeof setTimeout> | undefined
  try {
    // A stopped child ends too: SIGKILL follows its SIGTERM.
    await child.exited
    // The deadline is the child's: a pipe still open from here on is a grandchild's.
    clearTimeout(deadline)
    const drained = new Promise<void>((done) => {
      drain = setTimeout(done, DRAIN_MS)
    })
    await Promise.race([pipes, drained])
    await Promise.all([stdout.cancel(), stderr.cancel()])
  } finally {
    clearTimeout(deadline)
    clearTimeout(killTimer)
    clearTimeout(drain)
  }

  const out = stdout.read()
  const err = stderr.read()
  return {
    exitCode: child.exitCode,
    // Bun types a signal without a name as its number.
    signal: child.signalCode === null ? null : String(child.signalCode),
    stdout: out.text,
    stderr: err.text,
    timedOut,
    truncated: { stdout: out.truncated, stderr: err.truncated },
  }
}

/**
 * Runs `argv` and resolves with how it ended, a non-zero exit included; it throws only when the program cannot be
 * started. Past `timeoutMs` or an output cap the child gets SIGTERM, then SIGKILL after `graceMs`. Only the child
 * is signalled, not a process group. The call does not wait for pipes a grandchild still holds: they are read for half
 * a second after the child's exit, and what comes later is dropped.
 *
 * The span `process.run` names the program, never an argument: one may hold a secret.
 */
export function runProcess(
  argv: readonly string[],
  options: RunProcessOptions,
): Promise<ProcessResult> {
  const attributes = { 'process.executable.name': basename(argv[0] ?? '') }
  return withSpan('process.run', { attributes }, async (span) => {
    const result = await run(argv, options)
    if (result.exitCode !== null) span.setAttribute('process.exit.code', result.exitCode)
    span.setAttribute('basalt.process.timed_out', result.timedOut)
    if (result.timedOut || result.exitCode !== 0) span.setStatus({ code: SpanStatusCode.ERROR })
    return result
  })
}
