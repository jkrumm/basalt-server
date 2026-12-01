/**
 * Spike S7: the process-level measurements (items 2, 3 and 4). Run: `bun test/s7/measure.ts <scenario> [args]`.
 * Each scenario prints one `RESULT {json}` line.
 */
import { startS7Cluster, watchSessions, type S7Cluster } from './cluster.ts'

type Line = { at: number; id: string; event: string; [key: string]: unknown }
type Proc = {
  readonly id: string
  readonly lines: Line[]
  send(text: string): void
  kill(signal?: 'SIGKILL' | 'SIGTERM'): Promise<number>
  waitFor(event: string, timeoutMs: number, where?: (line: Line) => boolean): Promise<Line>
}

const WORKER = new URL('./worker.ts', import.meta.url).pathname

function spawn(c: S7Cluster, id: string, env: Record<string, string>): Proc {
  const child = Bun.spawn(['bun', WORKER], {
    env: { ...process.env, DATABASE_URL: c.roleUrl, S7_ID: id, ...env },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const lines: Line[] = []
  let exitCode: number | null = null
  void child.exited.then((code) => (exitCode = code))
  void (async () => {
    let buffer = ''
    for await (const chunk of child.stdout) {
      buffer += new TextDecoder().decode(chunk)
      let at = buffer.indexOf('\n')
      while (at >= 0) {
        const text = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        try {
          lines.push(JSON.parse(text) as Line)
        } catch {
          console.error('[' + id + '] ' + text)
        }
        at = buffer.indexOf('\n')
      }
    }
  })()
  return {
    id,
    lines,
    send(text) {
      child.stdin.write(text + '\n')
      child.stdin.flush()
    },
    async kill(signal = 'SIGTERM') {
      child.kill(signal)
      return child.exited
    },
    async waitFor(event, timeoutMs, where = () => true) {
      const until = Date.now() + timeoutMs
      for (;;) {
        const found = lines.find((line) => line.event === event && where(line))
        if (found) return found
        if (exitCode !== null)
          throw new Error(id + ': exited with code ' + exitCode + ' before "' + event + '"')
        if (Date.now() > until)
          throw new Error(
            id +
              ': no "' +
              event +
              '" in ' +
              timeoutMs +
              ' ms; lines: ' +
              JSON.stringify(lines.slice(-5)),
          )
        await Bun.sleep(25)
      }
    },
  }
}

const sec = (ms: number) => Math.round(ms) / 1000
const [scenario = '', ...args] = process.argv.slice(2)

async function kill(variant: string) {
  const settings: Record<string, Record<string, string>> = {
    // A queue-level expiry only; the monitor runs at its default of 60 s.
    expire30: { S7_EXPIRE: '30' },
    // Heartbeat 10 s, expiry left at its default of 15 min; the monitor at its default.
    hb10: { S7_HEARTBEAT: '10' },
    // Heartbeat 10 s and the monitor every 5 s.
    hb10mon5: { S7_HEARTBEAT: '10', S7_MONITOR: '5' },
    // Expiry 30 s and the monitor every 5 s.
    expire30mon5: { S7_EXPIRE: '30', S7_MONITOR: '5' },
    // The supervise pass (default 60 s) is the one that fails or retries what expired or missed its heartbeat.
    hb10sup5: { S7_HEARTBEAT: '10', S7_SUPERVISE: '5' },
    hb10sup15: { S7_HEARTBEAT: '10', S7_SUPERVISE: '15' },
    // The expiry and heartbeat sweep runs when a supervise pass finds the queue's monitor stamp older than the monitor interval,
    // so both intervals set how often it runs.
    hb10both5: { S7_HEARTBEAT: '10', S7_SUPERVISE: '5', S7_MONITOR: '5' },
    hb10both15: { S7_HEARTBEAT: '10', S7_SUPERVISE: '15', S7_MONITOR: '15' },
    expire30both5: { S7_EXPIRE: '30', S7_SUPERVISE: '5', S7_MONITOR: '5' },
    expire30sup5: { S7_EXPIRE: '30', S7_SUPERVISE: '5' },
    expire30sup15: { S7_EXPIRE: '30', S7_SUPERVISE: '15' },
  }
  const tuning = settings[variant]
  if (!tuning) throw new Error('unknown variant ' + variant)
  const c = await startS7Cluster()
  const base = { S7_JOB_MS: '600000', S7_BOSS_MAX: '3', S7_APP_MAX: '3', ...tuning }
  try {
    const b = spawn(c, 'b', base)
    await b.waitFor('ready', 60_000)
    const a = spawn(c, 'a', { ...base, S7_ENQUEUE: '1' })
    await a.waitFor('ready', 60_000)
    const first = await Promise.race([
      a.waitFor('job-start', 20_000),
      b.waitFor('job-start', 20_000),
    ])
    const victim = first.id === 'a' ? a : b
    const survivor = first.id === 'a' ? b : a
    const killedAt = Date.now()
    await victim.kill('SIGKILL')
    const trace: string[] = []
    const watcher = setInterval(async () => {
      const rows = await c.admin.unsafe(
        "select state, retry_count, expire_seconds, heartbeat_seconds, round(extract(epoch from (now() - started_on))::numeric, 1) as active_s, round(extract(epoch from (now() - heartbeat_on))::numeric, 1) as hb_age_s from reference.job where name = 's7-job'",
      )
      trace.push(sec(Date.now() - killedAt) + 's ' + JSON.stringify(rows[0]))
    }, 5_000)
    const second = await survivor.waitFor('job-start', 200_000)
    clearInterval(watcher)
    if (process.env['S7_TRACE']) console.log(trace.join('\n'))
    console.log(
      'RESULT ' +
        JSON.stringify({
          scenario: 'kill',
          variant,
          settings: tuning,
          secondsToSecondRun: sec(second.at - killedAt),
          retryCountOnSecondRun: second['retryCount'],
          sameJob: second['job'] === first['job'],
        }),
    )
    await a.kill('SIGKILL')
    await b.kill('SIGKILL')
  } finally {
    await c.stop()
  }
}

async function cron(precision: 'second' | 'minute', expression: string, seconds: number) {
  const c = await startS7Cluster()
  try {
    const env = {
      S7_BOSS_MAX: '3',
      S7_APP_MAX: '3',
      S7_CRON: expression,
      S7_CRON_PRECISION: precision,
    }
    const a = spawn(c, 'a', env)
    const b = spawn(c, 'b', env)
    await Promise.all([a.waitFor('scheduled', 60_000), b.waitFor('scheduled', 60_000)])
    await Bun.sleep(seconds * 1000)
    const fires = [...a.lines, ...b.lines].filter((line) => line.event === 'cron-fire')
    const rows = await c.admin.unsafe(
      "select id, to_char(created_on at time zone 'utc', 'HH24:MI:SS.MS') as created, to_char(start_after at time zone 'utc', 'HH24:MI:SS.MS') as start_after, singleton_key, to_char(singleton_on at time zone 'utc', 'HH24:MI:SS') as singleton_on, state from reference.job where name = 's7-cron' order by created_on",
    )
    // One tick is one minute for the minute precision; the second precision is read as rows against elapsed ticks.
    const perTick = new Map<string, number>()
    for (const row of rows) {
      const minute = String(row['created']).slice(0, 5)
      perTick.set(minute, (perTick.get(minute) ?? 0) + 1)
    }
    const byProcess = {
      a: fires.filter((f) => f.id === 'a').length,
      b: fires.filter((f) => f.id === 'b').length,
    }
    console.log(
      'RESULT ' +
        JSON.stringify({
          scenario: 'cron',
          precision,
          expression,
          seconds,
          jobRows: rows.length,
          ticks: perTick.size,
          maxJobsPerTick: Math.max(...perTick.values()),
          handlerFires: fires.length,
          byProcess,
          firstRows: process.env['S7_DUMP']
            ? await c.admin.unsafe(
                "select to_char(created_on at time zone 'utc','HH24:MI:SS.MS') as created, to_char(start_after at time zone 'utc','HH24:MI:SS.MS') as start_after, to_char(started_on at time zone 'utc','HH24:MI:SS.MS') as started, to_char(completed_on at time zone 'utc','HH24:MI:SS.MS') as completed, data, state, singleton_key, singleton_on from reference.job where name = 's7-cron' order by created_on limit 12",
              )
            : undefined,
        }),
    )
    await a.kill('SIGKILL')
    await b.kill('SIGKILL')
  } finally {
    await c.stop()
  }
}

async function sessions(
  count: number,
  driver: string,
  appMax: number,
  bossMax: number,
  extra: Record<string, string>,
) {
  const c = await startS7Cluster()
  const watch = watchSessions(c.admin)
  try {
    const env = {
      S7_DRIVER: driver,
      S7_APP_MAX: String(appMax),
      S7_BOSS_MAX: String(bossMax),
      S7_JOB_MS: '200',
      S7_CONCURRENCY: '2',
      S7_POLL: '0.5',
      ...extra,
    }
    const procs: Proc[] = []
    try {
      for (let n = 0; n < count; n++) {
        const p = spawn(c, 'p' + n, env)
        procs.push(p)
        await p.waitFor('ready', 60_000)
      }
      const boot = watch.snapshot()
      watch.reset()
      await Bun.sleep(20_000)
      const idle = watch.snapshot()
      watch.reset()
      for (const p of procs) p.send('enqueue ' + 100 / count)
      const done = () =>
        procs.reduce((sum, p) => sum + p.lines.filter((l) => l.event === 'job-done').length, 0)
      const started = Date.now()
      while (done() < 100 && Date.now() - started < 120_000) await Bun.sleep(100)
      await Bun.sleep(3_000)
      const load = watch.snapshot()
      const failed = procs.flatMap((p) => p.lines.filter((l) => l.event === 'boss-error'))
      console.log(
        'RESULT ' +
          JSON.stringify({
            scenario: 'sessions',
            processes: count,
            driver,
            appMax,
            bossMax,
            extra,
            bootPeak: boot,
            idlePeak: idle,
            loadPeak: load,
            jobsDone: done(),
            secondsToDrain: sec(Date.now() - started - 3000),
            bossErrors: failed.length,
            errorSample: failed[0]?.['message'],
          }),
      )
    } catch (error) {
      console.log(
        'RESULT ' +
          JSON.stringify({
            scenario: 'sessions',
            processes: count,
            driver,
            appMax,
            bossMax,
            extra,
            failed: String(error instanceof Error ? error.message : error).slice(0, 300),
            peakSoFar: watch.snapshot(),
          }),
      )
    }
    for (const p of procs) await p.kill('SIGKILL')
  } finally {
    watch.stop()
    await c.stop()
  }
}

if (scenario === 'kill') await kill(args[0] ?? 'expire30')
else if (scenario === 'cron')
  await cron(
    (args[0] as 'second' | 'minute') ?? 'second',
    args[1] ?? '*/10 * * * * *',
    Number(args[2] ?? 120),
  )
else if (scenario === 'rolling') {
  // A deploy overlap: the old process is under load while the new one boots (its two migration connections included).
  const appMax = Number(args[0] ?? 2)
  const bossMax = Number(args[1] ?? 2)
  const c = await startS7Cluster()
  const watch = watchSessions(c.admin)
  try {
    const env = {
      S7_APP_MAX: String(appMax),
      S7_BOSS_MAX: String(bossMax),
      S7_JOB_MS: '200',
      S7_CONCURRENCY: '2',
      S7_POLL: '0.5',
    }
    const old = spawn(c, 'old', env)
    await old.waitFor('ready', 60_000)
    watch.reset()
    old.send('enqueue 100')
    const fresh = spawn(c, 'new', env)
    await fresh.waitFor('ready', 60_000)
    fresh.send('enqueue 100')
    await Bun.sleep(15_000)
    console.log(
      'RESULT ' +
        JSON.stringify({
          scenario: 'rolling',
          appMax,
          bossMax,
          peak: watch.snapshot(),
          done: [old, fresh].map((p) => p.lines.filter((l) => l.event === 'job-done').length),
        }),
    )
    await old.kill('SIGKILL')
    await fresh.kill('SIGKILL')
  } finally {
    watch.stop()
    await c.stop()
  }
} else if (scenario === 'sessions') {
  const extra: Record<string, string> = {}
  for (const pair of args.slice(4)) {
    const [k, v] = pair.split('=')
    extra[k!] = v!
  }
  await sessions(
    Number(args[0] ?? 1),
    args[1] ?? 'bun-sql',
    Number(args[2] ?? 10),
    Number(args[3] ?? 10),
    extra,
  )
} else throw new Error('scenario: kill | cron | sessions')
process.exit(0)
