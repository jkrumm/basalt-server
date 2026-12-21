/**
 * Holds the "critical advisories" step of the reusable gate: it reads the step's script from the workflow YAML
 * and runs it with a fake `bun` first on PATH.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const workflow: unknown = Bun.YAML.parse(
  await Bun.file(join(import.meta.dir, '..', '.github', 'workflows', 'check.yml')).text(),
)

/** The script of the step named `name` in the `check` job. */
function stepScript(name: string): string {
  const steps = (workflow as { jobs: { check: { steps: { name?: string; run?: string }[] } } }).jobs
    .check.steps
  const step = steps.find((s) => s.name === name)
  if (step?.run === undefined) throw new Error(`no step "${name}" with a script in check.yml`)
  return step.run
}

/** The `with` map of the step that uses `action` in the `check` job. */
function actionWith(action: string): Record<string, unknown> {
  const steps = (
    workflow as { jobs: { check: { steps: { uses?: string; with?: Record<string, unknown> }[] } } }
  ).jobs.check.steps
  const step = steps.find((s) => s.uses?.startsWith(`${action}@`))
  if (step?.with === undefined) throw new Error(`no step using ${action} with inputs in check.yml`)
  return step.with
}

let dir = ''

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'check-workflow-'))
  // Prints FAKE_BUN_OUT, exits FAKE_BUN_RC, and counts each call in $FAKE_BUN_COUNT.
  const fake = join(dir, 'bun')
  await writeFile(
    fake,
    '#!/bin/sh\necho x >> "$FAKE_BUN_COUNT"\nprintf "%s\\n" "$FAKE_BUN_OUT"\nexit "$FAKE_BUN_RC"\n',
  )
  await chmod(fake, 0o755)
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function run(rc: number, out: string) {
  const count = join(dir, `count-${crypto.randomUUID()}`)
  const proc = Bun.spawn(['bash', '-eo', 'pipefail', '-c', stepScript('critical advisories')], {
    env: {
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      ADVISORY_RETRY_SLEEP: '0',
      FAKE_BUN_RC: String(rc),
      FAKE_BUN_OUT: out,
      FAKE_BUN_COUNT: count,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const calls = (await readFile(count, 'utf8').catch(() => '')).split('\n').filter(Boolean).length
  return { exitCode, output: stdout + stderr, calls }
}

describe('the Bun version', () => {
  test('the gate declares no bun-version input', () => {
    const on = workflow as { on: { workflow_call: { inputs: Record<string, unknown> } } }
    expect(Object.keys(on.on.workflow_call.inputs)).not.toContain('bun-version')
  })

  test('setup-bun reads packageManager from package.json and takes no version', () => {
    const w = actionWith('oven-sh/setup-bun')
    expect(w['bun-version-file']).toBe('package.json')
    expect(w).not.toHaveProperty('bun-version')
  })
})

describe('the coverage upload', () => {
  test('takes every package report outside node_modules and warns when none is written', () => {
    const w = actionWith('actions/upload-artifact')
    const patterns = String(w.path)
      .split('\n')
      .map((p) => p.trim())
      .filter(Boolean)
    expect(patterns).toContain('**/coverage/lcov.info')
    expect(patterns).toContain('!**/node_modules/**')
    expect(w['if-no-files-found']).toBe('warn')
  })
})

describe('the critical advisories step', () => {
  test('passes when bun audit exits 0', async () => {
    const r = await run(0, 'No vulnerabilities found (checked 50 packages)')
    expect(r.exitCode).toBe(0)
    expect(r.calls).toBe(1)
  })

  test('fails on a critical line, without a retry', async () => {
    const out = '  critical: Vite: Network-exposed development server'
    const r = await run(1, out)
    expect(r.exitCode).toBe(1)
    expect(r.calls).toBe(1)
    expect(r.output).toContain(out)
    expect(r.output).toContain('::error::')
  })

  test('warns and passes after three tries when the registry does not answer', async () => {
    const r = await run(
      1,
      'error: POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk ConnectionRefused',
    )
    expect(r.exitCode).toBe(0)
    expect(r.calls).toBe(3)
    expect(r.output).toContain('::warning::the advisory service did not answer')
  })
})
