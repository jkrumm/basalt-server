import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import {
  ghPorts,
  judge,
  main,
  type ProvenPorts,
  type PullRef,
  report,
  type Run,
} from './ci-proven.ts'

const SHA = 'c'.repeat(40)
const BASE = 'b'.repeat(40)
const HEAD = 'a'.repeat(40)

const green = (id: number, event = 'push'): Run => ({
  id,
  event,
  status: 'completed',
  conclusion: 'success',
  url: `https://ci/${id}`,
})
const pull: PullRef = { number: 7, headSha: HEAD, mergeSha: SHA, merged: true }

/** Everything proves: equal trees, a head containing the base, a green pull_request run, a green master. */
function ports(over: Partial<ProvenPorts> = {}): ProvenPorts {
  return {
    branchRuns: () => [green(90), green(80)],
    pullsOf: () => [pull],
    treeOf: () => 'T',
    contains: () => true,
    runsOn: () => [green(50, 'pull_request')],
    ...over,
  }
}

const stands = (over: Partial<ProvenPorts> = {}) =>
  judge({ ports: ports(over), sha: SHA, base: BASE })

describe('judge', () => {
  test('equal trees with a green head run stand on that run', () => {
    expect(stands()).toEqual({ stands: true, run: green(50, 'pull_request'), head: HEAD, pull: 7 })
  })

  test('another tree runs the full gate', () => {
    const verdict = stands({ treeOf: (sha) => (sha === SHA ? 'T1' : 'T2') })
    expect(verdict).toMatchObject({ stands: false, reason: expect.stringContaining('tree') })
  })

  test('a head with no green pull_request run runs the full gate', () => {
    const none: Run[] = [
      { ...green(50, 'pull_request'), conclusion: 'failure' },
      green(51, 'push'),
      { id: 52, event: 'pull_request', status: 'in_progress' },
    ]
    expect(stands({ runsOn: () => none })).toMatchObject({ stands: false })
    expect(stands({ runsOn: () => [] })).toMatchObject({ stands: false })
  })

  test('a direct push (no merged pull request for this commit) runs the full gate', () => {
    expect(stands({ pullsOf: () => [] })).toMatchObject({
      stands: false,
      reason: expect.stringContaining('direct push'),
    })
    expect(stands({ pullsOf: () => [{ ...pull, merged: false }] })).toMatchObject({ stands: false })
    expect(stands({ pullsOf: () => [{ ...pull, mergeSha: 'd'.repeat(40) }] })).toMatchObject({
      stands: false,
    })
    expect(stands({ pullsOf: () => [pull, { ...pull, number: 8 }] })).toMatchObject({
      stands: false,
    })
  })

  test('a head that lacks the master tip the push moved from runs the full gate', () => {
    expect(stands({ contains: () => false })).toMatchObject({ stands: false })
  })

  test('the head is compared with the base the push names', () => {
    const asked: string[] = []
    judge({
      ports: ports({
        contains: (head, ancestor) => {
          asked.push(`${head}:${ancestor}`)
          return true
        },
      }),
      sha: SHA,
      base: BASE,
    })
    expect(asked).toEqual([`${HEAD}:${BASE}`])
  })

  test('no known base (absent or an all-zero before) runs the full gate', () => {
    expect(judge({ ports: ports(), sha: SHA })).toMatchObject({ stands: false })
    expect(judge({ ports: ports(), sha: SHA, base: '0'.repeat(40) })).toMatchObject({
      stands: false,
    })
  })

  test('a red master runs the full gate, a cancelled or running run does not make it red', () => {
    const red: Run = { id: 91, status: 'completed', conclusion: 'failure', url: 'https://ci/91' }
    expect(stands({ branchRuns: () => [red, green(80)] })).toMatchObject({
      stands: false,
      reason: expect.stringContaining('failure'),
    })
    const noise: Run[] = [
      { id: 93, status: 'in_progress' },
      { id: 92, status: 'completed', conclusion: 'cancelled' },
      { id: 89, status: 'completed', conclusion: 'skipped' },
      green(80),
    ]
    expect(stands({ branchRuns: () => noise })).toMatchObject({ stands: true })
  })

  test('a lookup that failed runs the full gate and never throws', () => {
    const lookups: (keyof ProvenPorts)[] = ['branchRuns', 'pullsOf', 'treeOf', 'contains', 'runsOn']
    for (const name of lookups)
      expect(stands({ [name]: () => null })).toMatchObject({ stands: false })
  })
})

describe('report', () => {
  test('a standing run is the output and the summary names the head run', () => {
    const { output, summary } = report(stands())
    expect(output).toBe('run=50\n')
    expect(summary).toContain('https://ci/50')
    expect(summary).toContain(HEAD)
  })

  test('the full gate leaves the output empty and says why', () => {
    const { output, summary } = report(stands({ pullsOf: () => [] }))
    expect(output).toBe('run=\n')
    expect(summary).toStartWith('Full gate:')
  })
})

/** A listed run as `gh run list --json` prints it. */
const listed = (databaseId: number, event = 'push', url = `https://ci/${databaseId}`) => ({
  databaseId,
  event,
  status: 'completed',
  conclusion: 'success',
  url,
})

/** What the stub `gh` answers, one file per call; a missing file makes that call exit 1. */
const ANSWERS = {
  branch: [listed(99), listed(90)],
  head: [listed(50, 'pull_request')],
  pulls: [
    { number: 7, head: { sha: HEAD }, merge_commit_sha: SHA, merged_at: '2026-01-01T00:00:00Z' },
  ],
  commit: { commit: { tree: { sha: 'T' } } },
  compare: { status: 'ahead' },
}

const STUB = `#!/bin/sh
case "$*" in
  *--branch*) name=branch ;;
  *"--commit "*) name=head ;;
  */pulls) name=pulls ;;
  */compare/*) name=compare ;;
  *) name=commit ;;
esac
exec cat "$GH_ANSWERS/$name.json"
`

describe('against a stub gh', () => {
  const path = process.env.PATH
  let dir = ''

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ci-proven-'))
    await writeFile(join(dir, 'gh'), STUB)
    await chmod(join(dir, 'gh'), 0o755)
  })
  afterEach(() => {
    process.env.PATH = path
    delete process.env.GH_ANSWERS
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /** Puts the stub first on PATH and returns the run's environment, with fresh answer, event and output files. */
  async function setUp(over: Partial<Record<keyof typeof ANSWERS, unknown>> = {}) {
    const at = await mkdtemp(join(dir, 'run-'))
    for (const [name, answer] of Object.entries({ ...ANSWERS, ...over }))
      if (answer !== undefined) await writeFile(join(at, `${name}.json`), JSON.stringify(answer))
    await writeFile(join(at, 'event.json'), JSON.stringify({ before: BASE }))
    process.env.PATH = `${dir}${delimiter}${path}`
    process.env.GH_ANSWERS = at
    return {
      GITHUB_SHA: SHA,
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_REF_NAME: 'master',
      GITHUB_RUN_ID: '99',
      GITHUB_EVENT_PATH: join(at, 'event.json'),
      GITHUB_OUTPUT: join(at, 'output'),
      GITHUB_STEP_SUMMARY: join(at, 'summary'),
    }
  }

  const ports = (failed: (error: string) => void = (error) => expect.unreachable(error)) =>
    ghPorts({ repo: 'owner/repo', ref: 'master', runId: 99, failed })

  test('the ports read what gh answers, without the current run', async () => {
    await setUp()
    expect(ports().branchRuns()).toEqual([green(90)])
    expect(ports().pullsOf(SHA)).toEqual([pull])
    expect(ports().treeOf(SHA)).toBe('T')
    expect(ports().contains(HEAD, BASE)).toBe(true)
    expect(ports().runsOn(HEAD)).toEqual([green(50, 'pull_request')])
  })

  test('a gh that exits non-zero reads as null in every port', async () => {
    await setUp({
      branch: undefined,
      head: undefined,
      pulls: undefined,
      commit: undefined,
      compare: undefined,
    })
    const errors: string[] = []
    const read = ports((error) => errors.push(error))
    expect([
      read.branchRuns(),
      read.pullsOf(SHA),
      read.treeOf(SHA),
      read.contains(HEAD, BASE),
      read.runsOn(HEAD),
    ]).toEqual([null, null, null, null, null])
    expect(errors).toEqual([])
  })

  test('an answer past 1 MiB is read', async () => {
    const long = listed(90, 'push', `https://ci/${'x'.repeat(1_100_000)}`)
    await setUp({ branch: [long] })
    expect(ports().branchRuns()).toHaveLength(1)
  })

  test('main names the standing run in the outputs and the summary', async () => {
    const env = await setUp()
    main(env)
    expect(await readFile(env.GITHUB_OUTPUT, 'utf8')).toBe('run=50\n')
    expect(await readFile(env.GITHUB_STEP_SUMMARY, 'utf8')).toContain('https://ci/50')
  })

  test('a gh that cannot start is named in the summary', async () => {
    const env = await setUp()
    process.env.PATH = join(dir, 'nowhere')
    main(env)
    expect(await readFile(env.GITHUB_OUTPUT, 'utf8')).toBe('run=\n')
    expect(await readFile(env.GITHUB_STEP_SUMMARY, 'utf8')).toMatch(/`gh run list` did not run: .+/)
  })

  test('an incomplete environment or an unreadable event runs the full gate', async () => {
    const env = await setUp()
    main({ ...env, GITHUB_SHA: undefined })
    main({ ...env, GITHUB_EVENT_PATH: join(dir, 'no-event.json') })
    main({ ...env, GITHUB_EVENT_PATH: undefined })
    expect(await readFile(env.GITHUB_OUTPUT, 'utf8')).toBe('run=\n'.repeat(3))
  })

  test('the action runs the script from its own path and passes its output on', async () => {
    const action = Bun.YAML.parse(
      await readFile(join(import.meta.dir, '..', '.github/actions/proven/action.yml'), 'utf8'),
    ) as {
      inputs?: unknown
      outputs: { run: { value: string } }
      runs: { steps: { id: string; run: string }[] }
    }
    expect(action.inputs).toBeUndefined()
    const [step] = action.runs.steps
    expect(action.outputs.run.value).toBe(`\${{ steps.${step?.id}.outputs.run }}`)

    const env = await setUp()
    // A caller's checkout holds no script: the step runs from a directory without one.
    const done = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', step?.run ?? 'exit 1'], {
      cwd: dir,
      env: {
        ...process.env,
        ...env,
        GITHUB_ACTION_PATH: join(import.meta.dir, '..', '.github/actions/proven'),
      },
      timeout: 20_000,
    })
    expect(done.exitCode).toBe(0)
    expect(await readFile(env.GITHUB_OUTPUT, 'utf8')).toBe('run=50\n')
  })
})
