/**
 * deploy.sh against a throwaway repo and home, with `launchctl`, `curl`, `plutil`, `agw` and `bun` stubbed on PATH
 * (`bun -e`, which verify parses answers with, runs the real one). The stubbed service runs whatever `current` named
 * at its last start, and a commit listed in `broken` never answers.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const SCRIPT = resolve(import.meta.dir, 'deploy.sh')
// A failing deploy waits for the health deadline twice.
const TIMEOUT_MS = 30_000

const STUBS = {
  launchctl: `echo "$1" >> "$STATE/launchctl"
case "$1" in
  print)
    cat "$STATE/print" 2>/dev/null
    [ -f "$STATE/loaded" ] ;;
  bootstrap | kickstart) touch "$STATE/loaded"; basename "$(readlink "$ROOT_DIR/current")" > "$STATE/running" ;;
  bootout) rm -f "$STATE/loaded" "$STATE/running" ;;
esac`,
  curl: `running=$(cat "$STATE/running" 2>/dev/null)
for last; do :; done
case "$last" in
  */notes) cat "$STATE/notes-status" 2>/dev/null || printf 401 ;;
  *)
    [ -n "$running" ] && ! grep -qx "$running" "$STATE/broken" 2>/dev/null || exit 22
    printf '{"status":"ok","version":"%s"}' "$running" ;;
esac`,
  bun: `[ "$1" = -e ] && exec "$REAL_BUN" "$@"
exit 0`,
  // The OTLP endpoint is set in the plist when the test says so; no value is ever read.
  plutil: `[ -f "$STATE/plist-endpoint" ]`,
  // What the collector's query tool answers: the source list, then a count whose body the test chose.
  agw: `echo "$3 $4" >> "$STATE/agw"
case "$3" in
  clickstack_list_sources) cat "$STATE/sources.json" ;;
  clickstack_table) cat "$STATE/points.json" ;;
esac`,
  ps: `cat "$STATE/etime"`,
  // The full path: a bare `sleep` finds this stub on PATH. The health wait polls each second and would spin without it.
  sleep: `echo "$1" >> "$STATE/sleeps"
if [ "$1" = 1 ]; then /bin/sleep 0.1; fi`,
}

let tmp: string
let repo: string
let root: string
let state: string
let env: Record<string, string>

async function run(command: string[], extra: Record<string, string> = {}) {
  const child = Bun.spawn(command, {
    cwd: repo,
    env: { ...env, ...extra },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, out: out.trim(), err }
}

async function git(...args: string[]) {
  const result = await run(['git', ...args])
  if (result.code !== 0) throw new Error(`git ${args.join(' ')}: ${result.err}`)
  return result.out
}

/** A new commit on origin/master; answers its sha. */
async function commit(): Promise<string> {
  await git('commit', '--allow-empty', '-qm', 'next')
  await git('push', '-q', 'origin', 'master')
  return git('rev-parse', 'HEAD')
}

const deploy = (extra?: Record<string, string>) => run(['bash', SCRIPT], extra)
const current = async () => basename(await readlink(join(root, 'current')))
const marker = async () => (await Bun.file(join(root, 'deployed-sha')).text()).trim()
const calls = async () => (await Bun.file(join(state, 'launchctl')).text()).trim().split('\n')
const breakRelease = (sha: string) => Bun.write(join(state, 'broken'), `${sha}\n`)

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'deploy-test-'))
  repo = join(tmp, 'repo')
  root = join(tmp, 'home', '.basalt-reference')
  state = join(tmp, 'state')
  const bin = join(tmp, 'bin')
  for (const dir of [repo, state, bin]) await mkdir(dir, { recursive: true })
  for (const [name, body] of Object.entries(STUBS)) {
    await Bun.write(join(bin, name), `#!/bin/sh\n${body}\n`)
    await chmod(join(bin, name), 0o755)
  }
  await Bun.write(join(tmp, 'home/Library/LaunchAgents/com.jkrumm.basalt-reference.plist'), '')
  // Nothing of the caller's environment: no GIT_DIR of a hook, and a home that is not the real one.
  env = {
    // The stubs come first.
    PATH: `${bin}:${process.env['PATH']}`,
    HOME: join(tmp, 'home'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    BASALT_REFERENCE_REPO: repo,
    BASALT_REFERENCE_HEALTH_WAIT_SECS: '2',
    STATE: state,
    ROOT_DIR: root,
    REAL_BUN: process.execPath,
  }
  await run(['git', 'init', '-q', '--bare', '-b', 'master', join(tmp, 'origin.git')])
  await git('init', '-q', '-b', 'master')
  await git('remote', 'add', 'origin', join(tmp, 'origin.git'))
})
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('deploy', () => {
  test(
    'loads the service, then restarts it, and keeps three releases',
    async () => {
      const shas: string[] = []
      for (let i = 0; i < 4; i++) {
        shas.push(await commit())
        // Releases are ordered by the time of their last deploy.
        await Bun.sleep(20)
        expect((await deploy()).code).toBe(0)
      }
      expect(await current()).toBe(shas[3]!)
      expect(await marker()).toBe(shas[3]!)
      expect((await readdir(join(root, 'releases'))).toSorted()).toEqual(shas.slice(1).toSorted())
      const starts = (await calls()).filter((verb) => verb !== 'print')
      expect(starts).toEqual(['bootstrap', 'kickstart', 'kickstart', 'kickstart'])
    },
    TIMEOUT_MS,
  )

  test(
    'waits out the minimum runtime of a young process before it restarts it',
    async () => {
      await commit()
      await deploy()
      await Bun.write(join(state, 'print'), '\tminimum runtime = 60\n\tpid = 4242\n')
      await Bun.write(join(state, 'etime'), '   00:07\n')
      await commit()
      expect((await deploy()).out).toContain('is 7s old')
      expect((await Bun.file(join(state, 'sleeps')).text()).trim()).toBe('53')
      await Bun.write(join(state, 'etime'), '01-00:00:07\n')
      await commit()
      expect((await deploy()).out).not.toContain('waiting until')
    },
    TIMEOUT_MS,
  )

  test(
    'goes back to the previous release when the new one never answers',
    async () => {
      const good = await commit()
      expect((await deploy()).code).toBe(0)
      const bad = await commit()
      await breakRelease(bad)
      const result = await deploy()
      expect(result.code).toBe(1)
      expect(result.err).toContain(`deploy of ${bad} failed; ${good} runs again`)
      expect(await current()).toBe(good)
      expect(await marker()).toBe(good)
      expect((await Bun.file(join(state, 'running')).text()).trim()).toBe(good)
    },
    TIMEOUT_MS,
  )

  test(
    'prints only what the error log gained since the switch',
    async () => {
      const errLog = join(tmp, 'home/Library/Logs/basalt-reference.err.log')
      await Bun.write(errLog, 'old failure\n')
      await commit()
      expect((await deploy()).code).toBe(0)
      await breakRelease(await commit())
      const quiet = await deploy()
      expect(quiet.err).toContain('the error log is unchanged since the switch')
      expect(quiet.err).not.toContain('old failure')
      // The restart of the broken release writes a line.
      await Bun.write(
        join(tmp, 'bin/launchctl'),
        `#!/bin/sh\n[ "$1" = kickstart ] && echo 'new failure' >>"$HOME/Library/Logs/basalt-reference.err.log"\n${STUBS.launchctl}\n`,
      )
      await breakRelease(await commit())
      const noisy = await deploy()
      expect(noisy.err).toContain('new failure')
      expect(noisy.err).not.toContain('old failure')
    },
    TIMEOUT_MS,
  )

  test(
    'unloads a first release that never answers',
    async () => {
      await breakRelease(await commit())
      const result = await deploy()
      expect(result.code).toBe(1)
      expect(await calls()).toContain('bootout')
      expect(existsSync(join(root, 'current'))).toBe(false)
      expect(existsSync(join(root, 'deployed-sha'))).toBe(false)
    },
    TIMEOUT_MS,
  )

  test('with DRY_RUN prints the plan and changes nothing', async () => {
    const sha = await commit()
    const result = await deploy({ DRY_RUN: '1' })
    expect(result.code).toBe(0)
    expect(result.out).toContain(sha)
    expect(existsSync(root)).toBe(false)
    expect((await calls()).filter((verb) => verb !== 'print')).toEqual([])
  })

  test('refuses a checkout whose HEAD is not on origin/master', async () => {
    await commit()
    await git('commit', '--allow-empty', '-qm', 'local only')
    const result = await deploy()
    expect(result.code).toBe(1)
    expect(result.err).toContain('is not on origin/master')
    expect(existsSync(join(root, 'current'))).toBe(false)
  })
})

describe('verify and version', () => {
  test('fail before the first deploy', async () => {
    expect((await run(['bash', SCRIPT, 'version'])).code).toBe(1)
    expect((await run(['bash', SCRIPT, 'verify'])).code).toBe(1)
  })

  test(
    'answer for the deployed commit, and refuse an open notes route or a stopped service',
    async () => {
      const sha = await commit()
      await deploy()
      expect(await run(['bash', SCRIPT, 'version'])).toMatchObject({ code: 0, out: sha })
      expect((await run(['bash', SCRIPT, 'verify'])).code).toBe(0)
      await Bun.write(join(state, 'notes-status'), '200')
      expect((await run(['bash', SCRIPT, 'verify'])).err).toContain('answered 200, not 401')
      await rm(join(state, 'notes-status'))
      await rm(join(state, 'running'))
      expect((await run(['bash', SCRIPT, 'verify'])).code).toBe(1)
    },
    TIMEOUT_MS,
  )
})

describe('verify telemetry', () => {
  /** What the query tool answers, wrapped as `agw hdx query --format json` wraps it. */
  const envelope = (body: unknown) => JSON.stringify({ isError: false, text: JSON.stringify(body) })
  const answers = async (points: number) => {
    await Bun.write(
      join(state, 'sources.json'),
      envelope({
        sources: [
          { id: 'logs-source', kind: 'log' },
          { id: 'metrics-source', kind: 'metric' },
        ],
      }),
    )
    await Bun.write(
      join(state, 'points.json'),
      envelope({ result: { data: [{ points: String(points) }] } }),
    )
  }
  const queries = async () => (await Bun.file(join(state, 'agw')).text()).trim().split('\n')
  const verify = () => run(['bash', SCRIPT, 'verify'])
  let sha: string

  beforeEach(async () => {
    sha = await commit()
    expect((await deploy()).code).toBe(0)
  })

  test('is skipped with a line when no OTLP endpoint is set', async () => {
    await answers(0)
    const result = await verify()
    expect(result.code).toBe(0)
    expect(result.out).toContain('telemetry check skipped: no OTEL_EXPORTER_OTLP_ENDPOINT')
    expect(existsSync(join(state, 'agw'))).toBe(false)
  })

  test('with the endpoint in env.tpl, passes on a point of the deployed version and asks the metric source', async () => {
    await Bun.write(join(root, 'env.tpl'), 'API_TOKEN=token\nOTEL_EXPORTER_OTLP_ENDPOINT=x\n')
    await answers(1)
    const result = await verify()
    expect(result.code).toBe(0)
    expect(result.out).toContain(`telemetry: ${sha.slice(0, 7)} reports`)
    const [, table] = await queries()
    expect(table).toContain('clickstack_table')
    expect(table).toContain('metrics-source')
    expect(table).toContain('process.uptime')
    expect(table).toContain(`\\u0027${sha.slice(0, 7)}\\u0027`)
  })

  test('with the endpoint in the plist, fails after the wait when the version sent no point', async () => {
    await Bun.write(join(state, 'plist-endpoint'), '')
    await answers(0)
    const result = await verify()
    expect(result.code).toBe(1)
    expect(result.err).toContain(`no telemetry from ${sha.slice(0, 7)} in the last 15 minutes`)
    // 120 s at 10 s a poll: 13 queries, 12 sleeps (the stub only records them).
    expect((await queries()).filter((line) => line.startsWith('clickstack_table'))).toHaveLength(13)
    expect((await Bun.file(join(state, 'sleeps')).text()).trim().split('\n')).toHaveLength(12)
  })
})
