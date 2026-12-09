/**
 * The Effect lint: `effect-tsgo oxlint --type-aware` with the recommended preset, the bans of src/services at error,
 * and the layout bans of `.oxlintrc.json`. The source passes it, and a file planted with each banned construct is
 * refused. The plants live in src for the length of one test, so the overrides by path apply to them.
 */
import { expect, test } from 'bun:test'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const APP = fileURLToPath(new URL('../', import.meta.url))
const EFFECT_TSGO = join(APP, 'node_modules/.bin/effect-tsgo')

async function lint(...paths: string[]) {
  const child = Bun.spawn(
    [
      EFFECT_TSGO,
      'oxlint',
      '--type-aware',
      '--deny-warnings',
      '-c',
      'oxlint.effect.json',
      // The reporter's own format changes with the environment (an agent's shell gets a compact one): JSON does not.
      '--format',
      'json',
      ...paths,
    ],
    { cwd: APP, stdout: 'pipe', stderr: 'pipe' },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const report = JSON.parse(stdout) as { diagnostics: { code: string; filename: string }[] }
  return { diagnostics: report.diagnostics, stderr, code }
}

const SERVICE_PLANT = `import * as ByteSize from 'effect/ByteSize'
import * as Effect from 'effect/Effect'

export class Broken extends Error {}

export const planted = Effect.gen(function* () {
  try {
    yield* Effect.void
  } catch {
    yield* Effect.log('swallowed')
  }
  const response = yield* Effect.promise(() => fetch('http://127.0.0.1:9'))
  yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)))
  const both = Promise.all(['a', 'b'].map(() => response.text()))
  const pages = [response.text(), response.text()]
  const first = yield* Effect.promise(() => Promise.race(pages))
  return [both, first, Date.now(), process.env['PLANTED'], ByteSize.zero]
})

export async function later(): Promise<void> {
  await Promise.resolve()
}

export const floating = Effect.sync(() => {
  Effect.log('never runs')
})
`

const CORE_PLANT = `import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'

export const planted = [Effect.void, new Elysia()]
`

test('the source passes the Effect lint', async () => {
  expect(await lint('src')).toEqual({ diagnostics: [], stderr: '', code: 0 })
}, 60_000)

test('each banned construct is refused where it is planted', async () => {
  const service = join(APP, 'src/services/planted-lint.ts')
  const core = join(APP, 'src/core/planted-lint.ts')
  await writeFile(service, SERVICE_PLANT)
  await writeFile(core, CORE_PLANT)
  try {
    const { diagnostics, code } = await lint(service, core)
    expect(code).toBe(1)
    const rules = new Set(diagnostics.map((diagnostic) => diagnostic.code))
    for (const rule of [
      'basalt-server-effect(no-try-statement)',
      'eslint(no-restricted-imports)',
      'effecttsgo(try-catch-in-effect-gen)',
      'effecttsgo(global-fetch-in-effect)',
      'effecttsgo(global-timers)',
      'effecttsgo(new-promise)',
      'effecttsgo(promise-all-in-effect)',
      'effecttsgo(promise-race-in-effect)',
      'effecttsgo(global-date-in-effect)',
      'effecttsgo(process-env-in-effect)',
      'effecttsgo(extends-native-error)',
      'effecttsgo(async-function)',
      'effecttsgo(floating-effect)',
      'effecttsgo(unstable-api-usage)',
    ]) {
      expect({ rule, fired: rules.has(rule) }).toEqual({ rule, fired: true })
    }
    // Both imports of the core plant.
    const imports = diagnostics.filter(
      (diagnostic) => diagnostic.code === 'eslint(no-restricted-imports)',
    )
    expect(imports.map((diagnostic) => diagnostic.filename)).toEqual([
      'src/core/planted-lint.ts',
      'src/core/planted-lint.ts',
    ])
  } finally {
    await rm(service, { force: true })
    await rm(core, { force: true })
  }
}, 60_000)
