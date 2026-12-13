import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename } from 'node:path'

import { ProcessStartError, runProcess, type RunProcessOptions } from '../src/process.ts'
import { SpanStatusCode } from '../src/telemetry/index.ts'
import { recordingTelemetry, type RecordingTelemetry } from '../src/test-kit/telemetry.ts'

const script = (
  source: string,
  options: Partial<RunProcessOptions> = {},
  args: readonly string[] = [],
) => runProcess([process.execPath, '-e', source, ...args], { timeoutMs: 20_000, ...options })

const forever = 'setInterval(() => {}, 1000)'

test('resolves with the exit code and both streams, a non-zero exit too', async () => {
  const result = await script(
    "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)",
  )
  expect(result).toEqual({
    exitCode: 3,
    signal: null,
    stdout: 'out',
    stderr: 'err',
    timedOut: false,
    truncated: { stdout: false, stderr: false },
  })
})

test('hands over stdin, the working directory and the whole environment', async () => {
  const cwd = realpathSync(tmpdir())
  process.env['PROCESS_TEST_LEAK'] = 'yes'
  const result = await script(
    "console.log(JSON.stringify([await Bun.stdin.text(), process.cwd(), process.env.GIVEN, process.env.PROCESS_TEST_LEAK ?? 'absent']))",
    { stdin: 'piped', cwd, env: { GIVEN: 'value' } },
  )
  delete process.env['PROCESS_TEST_LEAK']
  expect(JSON.parse(result.stdout)).toEqual(['piped', cwd, 'value', 'absent'])
})

test('passes an argument as one argument, with no shell to read it', async () => {
  const argument = 'two words; echo $HOME && * | "quoted"'
  const result = await script('console.log(JSON.stringify(process.argv.slice(1)))', {}, [argument])
  expect(JSON.parse(result.stdout)).toEqual([argument])
})

test('stops a child past timeoutMs with SIGTERM', async () => {
  const result = await script(forever, { timeoutMs: 200 })
  expect(result).toMatchObject({ exitCode: null, signal: 'SIGTERM', timedOut: true })
})

// A grandchild that outlives the test's calls and holds both pipes; its pid is the first line of stdout.
const grandchild = `const held = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 60000)'], { stdout: 'inherit', stderr: 'inherit' }); held.unref(); console.log(held.pid)`

// These wait out seconds of timeouts, so they run at once.
describe.concurrent('waits', () => {
  test('kills a child that ignores SIGTERM after the grace', async () => {
    const result = await script(
      `process.on('SIGTERM', () => console.log('ignored')); console.log('ready'); ${forever}`,
      { timeoutMs: 2000, graceMs: 200 },
    )
    expect(result).toMatchObject({ exitCode: null, signal: 'SIGKILL', timedOut: true })
    expect(result.stdout).toBe('ready\nignored\n')
  })

  test.each([
    ['a child that exits', '', { exitCode: 0, signal: null, timedOut: false }],
    ['a child it has to stop', forever, { exitCode: null, signal: 'SIGTERM', timedOut: true }],
  ])('does not wait for pipes a grandchild holds: %s', async (_label, rest, expected) => {
    const result = await script(`${grandchild}; ${rest}`, { timeoutMs: 3000 })
    // Throws when the grandchild is gone, so this also shows it was alive and holding the pipes.
    const pid = Number(result.stdout)
    // 0 would signal this test run's own process group.
    expect(pid).toBeGreaterThan(0)
    process.kill(pid, 'SIGKILL')
    expect(result).toMatchObject(expected)
  })

  test('does not hand over a last line that a grandchild left open', async () => {
    const lines: string[] = []
    const result = await script(grandchild + "; process.stderr.write('partial')", {
      timeoutMs: 3000,
      onStderrLine: (line) => {
        lines.push(line)
      },
    })
    // Throws when the grandchild is gone, so this also shows it was alive and holding the pipe.
    const pid = Number(result.stdout)
    expect(pid).toBeGreaterThan(0)
    process.kill(pid, 'SIGKILL')
    expect(lines).toEqual([])
    expect(result.stderr).toBe('partial')
  })
})

test('tells a start failure from a throw of onStderrLine by its class, not its message', async () => {
  const start = await runProcess(['no-such-program'], { timeoutMs: 1000 }).catch(
    (cause: unknown) => cause,
  )
  expect(start).toBeInstanceOf(ProcessStartError)

  const callbackFailure = new Error('the callback failed')
  const thrown = await script("console.error('one'); setInterval(() => {}, 1000)", {
    onStderrLine: () => {
      throw callbackFailure
    },
  }).catch((cause: unknown) => cause)
  expect(thrown).toBe(callbackFailure)
  expect(thrown).not.toBeInstanceOf(ProcessStartError)
})

test('stops a child past the stdout cap and keeps what fit', async () => {
  const result = await script(`process.stdout.write('x'.repeat(100_000)); ${forever}`, {
    maxStdoutBytes: 1000,
  })
  expect(result.stdout).toBe('x'.repeat(1000))
  expect(result).toMatchObject({
    signal: 'SIGTERM',
    timedOut: false,
    truncated: { stdout: true, stderr: false },
  })
})

test('hands each stderr line over while the child still runs', async () => {
  let announce: (line: string) => void = () => {}
  const firstLine = new Promise<string>((resolve) => {
    announce = resolve
  })
  let settled = false
  const running = script("console.error('one'); setTimeout(() => {}, 1000)", {
    onStderrLine: (line) => announce(line),
  }).finally(() => {
    settled = true
  })
  expect(await firstLine).toBe('one')
  expect(settled).toBe(false)
  expect(await running).toMatchObject({ exitCode: 0, stderr: 'one\n' })
})

test('splits stderr into lines, a line longer than one read and a last line with no newline too', async () => {
  const lines: string[] = []
  await script("process.stderr.write('x'.repeat(70_000) + '\\none\\r\\nlast')", {
    maxStderrBytes: 200_000,
    onStderrLine: (line) => {
      lines.push(line)
    },
  })
  expect(lines).toEqual(['x'.repeat(70_000), 'one', 'last'])
})

test('a throwing onStderrLine stops the child and rejects with its error', async () => {
  const failure = new Error('the callback failed')
  const started = Date.now()
  await expect(
    script("console.error('one'); setInterval(() => {}, 1000)", {
      onStderrLine: () => {
        throw failure
      },
    }),
  ).rejects.toBe(failure)
  expect(Date.now() - started).toBeLessThan(10_000)
})

test('refuses an async onStderrLine: the child stops and the call rejects with a TypeError', async () => {
  await expect(
    script("console.error('one'); setInterval(() => {}, 1000)", {
      onStderrLine: async () => {
        throw new Error('the async callback failed')
      },
    }),
  ).rejects.toBeInstanceOf(TypeError)
})

test('caps stderr at 64 KiB by default', async () => {
  const result = await script(`process.stderr.write('x'.repeat(100_000)); ${forever}`)
  expect(result.stderr).toHaveLength(64 * 1024)
  expect(result.truncated).toEqual({ stdout: false, stderr: true })
})

test('cuts no character in half, and an output at the cap is whole', async () => {
  const half = await script("process.stdout.write('aé')", { maxStdoutBytes: 2 })
  expect(half).toMatchObject({ stdout: 'a', truncated: { stdout: true } })
  const whole = await script("process.stdout.write('aé')", { maxStdoutBytes: 3 })
  expect(whole).toMatchObject({ stdout: 'aé', truncated: { stdout: false } })
})

describe('spans', () => {
  // The recorder is the whole process's, so only the tests that read it start it: no two of them may run at once.
  let recording: RecordingTelemetry

  beforeEach(() => {
    recording = recordingTelemetry()
  })

  afterEach(() => recording.stop())

  test.each([
    ['a name that is nowhere on PATH', 'no-such-program'],
    ['a path that is not there', '/no/such/program'],
    ['a file that is not executable', import.meta.path],
  ])('throws naming only the executable for %s', async (_label, executable) => {
    const failing = runProcess([executable, '--token=example-secret'], { timeoutMs: 1000 })
    const error = (await failing.catch((cause: unknown) => cause)) as Error
    expect(error.message).toBe(`cannot start ${executable}`)
    expect(Bun.inspect(error)).not.toContain('example-secret')
    expect(recording.spans).toMatchObject([
      { name: 'process.run', status: { code: SpanStatusCode.ERROR } },
    ])
    expect(JSON.stringify(recording.spans)).not.toContain('example-secret')
  })

  test('records a span with the program, the exit code and no argument', async () => {
    await script('0', {}, ['example-secret'])
    await script('process.exit(2)')
    await script(forever, { timeoutMs: 200 })
    const program = basename(process.execPath)
    expect(
      recording.spans.map(({ name, attributes, status }) => ({ name, attributes, status })),
    ).toEqual([
      {
        name: 'process.run',
        attributes: {
          'process.executable.name': program,
          'process.exit.code': 0,
          'basalt.process.timed_out': false,
        },
        status: { code: SpanStatusCode.UNSET },
      },
      {
        name: 'process.run',
        attributes: {
          'process.executable.name': program,
          'process.exit.code': 2,
          'basalt.process.timed_out': false,
        },
        status: { code: SpanStatusCode.ERROR },
      },
      {
        name: 'process.run',
        attributes: { 'process.executable.name': program, 'basalt.process.timed_out': true },
        status: { code: SpanStatusCode.ERROR },
      },
    ])
    expect(JSON.stringify(recording.spans)).not.toContain('example-secret')
  })
})
