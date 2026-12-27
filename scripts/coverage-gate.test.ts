/**
 * Holds the coverage gate: what `bunfig.toml` must keep, and that the pinned Bun still turns a run
 * red when a file is under the floor.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from './coverage-floor.ts'

// Each case starts a Bun process, which takes seconds on a loaded host.
const TIMEOUT_MS = 30_000

const bunfig: unknown = Bun.TOML.parse(
  await Bun.file(join(import.meta.dir, '..', 'bunfig.toml')).text(),
)

/** The repo's reporters, as bunfig.toml holds them: the fixture runs with the same. */
function reporters(): unknown {
  if (typeof bunfig !== 'object' || bunfig === null || !('test' in bunfig)) return undefined
  const section = bunfig.test
  if (typeof section !== 'object' || section === null) return undefined
  return 'coverageReporter' in section ? section.coverageReporter : undefined
}

describe('bunfig.toml', () => {
  test('keeps coverage on with the text and lcov reporters', () => {
    expect(bunfig).toHaveProperty('test.coverage', true)
    expect(reporters()).toEqual(expect.arrayContaining(['text', 'lcov']))
  })

  // Bun ignores a key it does not know, so a typo would drop the floor without a word.
  test('sets a floor for lines and functions', () => {
    expect(bunfig).toHaveProperty('test.coverageThreshold', {
      lines: expect.any(Number),
      functions: expect.any(Number),
    })
  })
})

describe('the floor', () => {
  let fixture: string

  beforeAll(async () => {
    fixture = await mkdtemp(join(tmpdir(), 'coverage-gate-'))
    await Bun.write(join(fixture, 'src/full.ts'), 'export function one() {\n  return 1\n}\n')
    await Bun.write(
      join(fixture, 'src/half.ts'),
      `export function used() {
  return 1
}
export function untested(value: number) {
  const next = value + 1
  const twice = next * 2
  return twice
}
`,
    )
    await Bun.write(
      join(fixture, 'half.test.ts'),
      `import { expect, test } from 'bun:test'
import { one } from './src/full.ts'
import { used } from './src/half.ts'
test('calls all but one function', () => {
  expect(one()).toBe(used())
})
`,
    )
  })
  afterAll(async () => {
    await rm(fixture, { recursive: true, force: true })
  })

  /** Runs the fixture's passing test with the repo's reporters and the same floor for both columns. */
  async function run(floor: number): Promise<{ code: number; output: string }> {
    await Bun.write(
      join(fixture, 'bunfig.toml'),
      `[test]
coverage = true
coverageReporter = ${JSON.stringify(reporters())}
coverageThreshold = { lines = ${floor}, functions = ${floor} }
`,
    )
    const child = Bun.spawn([process.execPath, 'test'], {
      cwd: fixture,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { code, output: stdout + stderr }
  }

  test(
    'passes a run whose every file is above it',
    async () => {
      const { code, output } = await run(0.1)
      expect(output).toContain('src/half.ts')
      expect(code).toBe(0)
      expect(await main([fixture])).toBe('coverage floor: no file under it')
    },
    TIMEOUT_MS,
  )

  // half.ts is at 50% of its functions and under 50% of its lines; the mean of both files is above 0.6.
  test(
    'fails a run with one file under it, although the mean is above',
    async () => {
      const { code, output } = await run(0.6)
      expect(output).toContain('1 pass')
      expect(code).not.toBe(0)
      // The red run names the file, not the one above it.
      const named = await main([fixture])
      expect(named).toContain('src/half.ts: lines 33.33% (floor 60.00%)')
      expect(named).not.toContain('src/full.ts')
    },
    TIMEOUT_MS,
  )
})

describe('the test target', () => {
  // A red run names the files under the floor, and the exit code stays bun's.
  test("runs the floor report after bun test and returns bun's exit code", async () => {
    const makefile = await Bun.file(join(import.meta.dir, '..', 'Makefile')).text()
    expect(makefile).toContain('rm -f coverage/lcov.info')
    const runs = makefile.split('\n').filter((line) => line.includes('$(JSC_LEAN) bun test'))
    expect(runs).toHaveLength(2)
    for (const line of runs) expect(line).toContain('bun scripts/coverage-floor.ts; exit $$rc')
  })
})
