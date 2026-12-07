/**
 * A server's real entry file as a process, for a smoke test of boot, `/health` and the drain. Both
 * pipes are read while the process runs, so a full pipe cannot stall it and what it wrote is there when
 * something fails.
 */
import { freePort } from './port.ts'
import { until } from './until.ts'

export type ServerProcessOptions = {
  /** the entry file; a relative path is from `cwd` */
  readonly entry: string
  /** the whole environment: nothing of this process's, and no `.env` file, is added to it */
  readonly env: Readonly<Record<string, string | undefined>>
  /** the working directory; default the caller's */
  readonly cwd?: string
  /** modules loaded before the entry; a relative path is from `cwd` and starts with `./` */
  readonly preload?: readonly string[]
  /** the port to listen on; default a free one */
  readonly port?: number
  /** the variable that hands the port to the process; default `PORT` */
  readonly portVariable?: string
  /** the path readiness and health() request; default `/health` */
  readonly healthPath?: string
  /** how long the boot, the whole run or the stop may take before the process is killed; default 30000 */
  readonly timeoutMs?: number
}

export type ProcessOutput = {
  readonly stdout: string
  readonly stderr: string
}

export type ProcessExit = ProcessOutput & {
  /** the exit code; 128 plus the signal's number when a signal ended the process */
  readonly code: number
}

export type ServerProcess = {
  /** `http://127.0.0.1:<port>`, without a trailing slash */
  readonly base: string
  /** GET the configured health path on a connection of its own, which a drain does not have to wait for */
  health(): Promise<Response>
  /** what the process has written so far */
  output(): ProcessOutput
  /** sends SIGTERM at once and resolves with the exit; a process that already ended resolves too */
  stop(): Promise<ProcessExit>
  /** SIGKILL, for a clean-up that runs whatever the test did */
  kill(): void
}

/** What a stream has carried so far, and when it ended. */
function collect(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let text = ''
  const ended = (async () => {
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true })
  })()
  return { text: () => text, ended }
}

async function spawn(options: ServerProcessOptions) {
  const { entry, env, cwd, preload = [], portVariable = 'PORT', timeoutMs = 30_000 } = options
  const port = options.port ?? (await freePort())
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      ...preload.flatMap((module) => ['--preload', module]),
      entry,
    ],
    {
      // Left out when unset: under exactOptionalPropertyTypes `cwd` does not take undefined.
      ...(cwd === undefined ? {} : { cwd }),
      env: { ...env, [portVariable]: String(port) },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const stdout = collect(child.stdout)
  const stderr = collect(child.stderr)
  const output = (): ProcessOutput => ({ stdout: stdout.text(), stderr: stderr.text() })
  const exit = Promise.all([child.exited, stdout.ended, stderr.ended]).then(
    ([code]): ProcessExit => ({ code, ...output() }),
  )
  const kill = () => child.kill('SIGKILL')

  /** Waits for `done`; if it fails or takes too long, kills the process and says what it wrote. */
  const orKill = async <T>(done: () => Promise<T>, label: string): Promise<NonNullable<T>> => {
    try {
      return await until(done, label, timeoutMs)
    } catch (cause) {
      kill()
      const reason = cause instanceof Error ? cause.message : String(cause)
      const { stdout: out, stderr: err } = output()
      throw new Error(`${entry}: ${reason}\nstdout:\n${out}\nstderr:\n${err}`, { cause })
    }
  }

  return { child, port, exit, output, kill, orKill }
}

/**
 * Runs the entry to its end, for a boot that is meant to fail. A process still running after
 * `timeoutMs` is killed and the call throws.
 */
export async function runServerProcess(options: ServerProcessOptions): Promise<ProcessExit> {
  const { exit, orKill } = await spawn(options)
  return orKill(() => exit, 'the process to end')
}

/**
 * Starts the entry and resolves once the health path (default `/health`) answers 2xx. When it ends first or does not answer in
 * `timeoutMs`, it is killed and the call throws with what it wrote. Put `kill()` in `afterAll` or
 * `finally`.
 */
export async function startServerProcess(options: ServerProcessOptions): Promise<ServerProcess> {
  const { child, port, exit, output, kill, orKill } = await spawn(options)
  const base = `http://127.0.0.1:${port}`
  const healthPath = options.healthPath ?? '/health'
  const health = () => fetch(`${base}${healthPath}`, { headers: { connection: 'close' } })

  await orKill(async () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      // `exit` also waits for the pipes, so the error below carries all the process wrote.
      const { code } = await exit
      throw new Error(`the process ended with ${code} before ${healthPath} answered`)
    }
    // Refused until the listener is up.
    const response = await health().catch(() => undefined)
    await response?.body?.cancel()
    return response?.ok
  }, `${healthPath} to answer`)

  return {
    base,
    health,
    output,
    stop() {
      child.kill('SIGTERM')
      return orKill(() => exit, 'the process to end after SIGTERM')
    },
    kill,
  }
}
