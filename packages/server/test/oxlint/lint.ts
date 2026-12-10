/**
 * Runs oxlint over the fixtures as a server would: a copy of them in a directory that already holds
 * `node_modules/basalt-server`. The preset's test and the pack test share it, so the installed
 * tarball is held to the same findings as the workspace.
 */
import { cp } from 'node:fs/promises'
import { join, resolve } from 'node:path'

/** Every finding the preset has on the fixtures, as `path rule`; every other fixture line is quiet. */
export const EXPECTED = [
  'src/app/use-case.ts eslint(no-console)',
  'src/app/use-case.ts eslint(no-restricted-imports)',
  'src/app/use-case.ts eslint(no-restricted-imports)',
  'src/app/use-case.ts eslint(no-restricted-imports)',
  'src/http/traced.ts eslint(no-restricted-imports)',
  ...Array<string>(5).fill('test/matchers.ts basalt-server(await-matcher)'),
  'test/mocked.ts eslint(no-restricted-properties)',
  'test/serve.ts basalt-server(serve-port-zero)',
  'test/telemetry.ts eslint(no-restricted-imports)',
]

const FIXTURES = join(import.meta.dir, 'fixtures')
const BIN = resolve(import.meta.dir, '../../../..', 'node_modules/.bin')

export type Lint = { code: number; findings: string[]; output: string }

/** `bin` holds oxlint and tsgolint: the workspace's, unless the caller installed its own. */
export async function lintFixtures(
  consumer: string,
  config: Record<string, unknown> = {},
  bin: string = BIN,
): Promise<Lint> {
  await cp(FIXTURES, consumer, { recursive: true })
  await Bun.write(
    join(consumer, '.oxlintrc.json'),
    JSON.stringify({
      extends: ['./node_modules/basalt-server/oxlint.json'],
      ignorePatterns: ['node_modules'],
      ...config,
    }),
  )
  // The directories by name: the scratch project of the pack test holds more than the fixtures.
  const child = Bun.spawn(
    [
      join(bin, 'oxlint'),
      '--type-aware',
      '--deny-warnings',
      '-f',
      'unix',
      'src',
      'test',
      'scripts',
    ],
    {
      cwd: consumer,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, OXLINT_TSGOLINT_PATH: join(bin, 'tsgolint') },
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  // `path:line:column: message [Error/rule]`
  const findings = [...stdout.matchAll(/^(.+?):\d+:\d+: .*\[\w+\/(.+)\]$/gm)]
    .map(([, path, rule]) => `${path} ${rule}`)
    .toSorted()
  return { code, findings, output: `${stdout}${stderr}` }
}
