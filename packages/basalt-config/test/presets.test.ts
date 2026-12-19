/**
 * Holds what a consumer gets by extending the base files. That oxlint carries `categories` and
 * `options` through `extends` is observed, not documented (docs/spikes/s3.md), so a later oxlint
 * that stops doing it fails here.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import oxfmt from '../oxfmt.json' with { type: 'json' }
import oxlint from '../oxlint.json' with { type: 'json' }

// Each case starts a tool, which takes seconds on a loaded host.
const TIMEOUT_MS = 30_000

const packageDir = resolve(import.meta.dir, '..')
const bin = resolve(packageDir, '../..', 'node_modules/.bin')

let consumer: string
beforeAll(async () => {
  consumer = await mkdtemp(join(tmpdir(), 'preset-consumer-'))
  await mkdir(join(consumer, 'node_modules'))
  await symlink(packageDir, join(consumer, 'node_modules/basalt-config'))
  await Bun.write(
    join(consumer, '.oxlintrc.json'),
    // `ignorePatterns` is not inherited, so a consumer writes its own: without it oxlint walks into
    // the linked package and its tools.
    JSON.stringify({
      extends: ['./node_modules/basalt-config/oxlint.json'],
      ignorePatterns: ['node_modules'],
    }),
  )
  await Bun.write(join(consumer, 'index.ts'), 'export const loose: any = 1\n')
  await Bun.write(
    join(consumer, 'floating.ts'),
    'export function start(): void {\n  Promise.resolve(1)\n}\n',
  )
  // Rules the base leaves off, which fire in volume on type-aware adoption (README, "Left off").
  await Bun.write(
    join(consumer, 'left-off.ts'),
    [
      "export const parsed = JSON.parse('1') as number",
      'export function outer(xs: number[]): number[] {',
      '  return xs.map((x) => {',
      '    const add = (y: number): number => y + 1',
      '    return add(x)',
      '  })',
      '}',
      'export function early(x: number): number | undefined {',
      '  if (x > 1) return 1',
      '}',
      'export function shadowed(x: number): number {',
      '  const value = x',
      '  {',
      '    const value = 2',
      '    return value + x',
      '  }',
      '}',
      'export const label = String({})',
      "export const got = fetch('http://localhost', { method: 'GET', body: undefined })",
      '',
    ].join('\n'),
  )
  const awaited = 'export async function wait(): Promise<void> {\n  await 1\n}\n'
  await Bun.write(join(consumer, 'awaited.ts'), awaited)
  await Bun.write(join(consumer, 'awaited.test.ts'), awaited)
})
afterAll(async () => {
  await rm(consumer, { recursive: true, force: true })
})

async function run(command: string[]): Promise<{ code: number; stdout: string }> {
  const child = Bun.spawn(command, {
    cwd: consumer,
    stdout: 'pipe',
    stderr: 'inherit',
    // The scratch consumer has no tsgolint of its own: oxlint takes the workspace's.
    env: { ...process.env, OXLINT_TSGOLINT_PATH: join(bin, 'tsgolint') },
  })
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  return { code, stdout }
}

const WARNING_SEVERITY = JSON.stringify('warn')

describe('the oxlint base', () => {
  test('sets nothing to warn and names no frontend or backend plugin', () => {
    expect(JSON.stringify(oxlint)).not.toContain(WARNING_SEVERITY)
    expect(oxlint.plugins).toEqual(['typescript', 'import', 'unicorn', 'promise', 'oxc'])
  })

  test(
    'reaches a consumer with both categories, the plugins and the rules',
    async () => {
      const { stdout } = await run([join(bin, 'oxlint'), '--print-config'])
      const effective: unknown = JSON.parse(stdout)
      expect(effective).toMatchObject({
        categories: { correctness: 'deny', suspicious: 'deny' },
      })
      expect(effective).toHaveProperty('plugins', expect.arrayContaining(oxlint.plugins))
      const rules = Object.keys(oxlint.rules)
      for (const rule of rules) expect(stdout).toContain(`"${rule}": `)
      expect(stdout).not.toContain(WARNING_SEVERITY)
    },
    TIMEOUT_MS,
  )

  test(
    'lints type-aware without a flag',
    async () => {
      const { code, stdout } = await run([join(bin, 'oxlint'), '-f', 'unix'])
      expect(stdout).toContain('no-floating-promises')
      expect(stdout).toContain('no-explicit-any')
      expect(code).toBe(1)
    },
    TIMEOUT_MS,
  )
})

describe('the oxlint base, rules left off', () => {
  test(
    'stays quiet on the rules the README lists as off, and on await-thenable in test files only',
    async () => {
      const { stdout } = await run([join(bin, 'oxlint'), '-f', 'unix'])
      for (const rule of [
        'no-unsafe-type-assertion',
        'no-unnecessary-type-assertion',
        'consistent-return',
        'no-base-to-string',
        'no-shadow',
        'consistent-function-scoping',
        'no-invalid-fetch-options',
      ])
        expect(stdout).not.toContain(rule)
      const thenable = stdout.split('\n').filter((line) => line.includes('await-thenable'))
      expect(thenable).toHaveLength(1)
      expect(thenable[0]).toStartWith('awaited.ts:')
    },
    TIMEOUT_MS,
  )

  test(
    'holds its levels when it is listed after a preset that warns',
    async () => {
      await Bun.write(
        join(consumer, 'preset.json'),
        JSON.stringify({ categories: { suspicious: 'warn' }, rules: { 'no-console': 'warn' } }),
      )
      await Bun.write(
        join(consumer, 'ordered', '.oxlintrc.json'),
        JSON.stringify({
          extends: ['../preset.json', '../node_modules/basalt-config/oxlint.json'],
          ignorePatterns: ['node_modules'],
        }),
      )
      await Bun.write(
        join(consumer, 'ordered', 'src.ts'),
        'export async function wait(): Promise<void> {\n  await 1\n}\n',
      )
      const { stdout } = await run([
        join(bin, 'oxlint'),
        '-f',
        'unix',
        '-c',
        'ordered/.oxlintrc.json',
        'ordered',
      ])
      expect(stdout).toContain('[Error/typescript(await-thenable)]')
      expect(stdout).not.toContain('[Warning/')
    },
    TIMEOUT_MS,
  )
})

describe('the format keys', () => {
  test('are width 100, single quotes, no semicolons and trailing commas', () => {
    expect(oxfmt).toEqual({
      printWidth: 100,
      singleQuote: true,
      semi: false,
      trailingComma: 'all',
    })
  })
})

describe('the tsconfig base', () => {
  test.each([
    'basalt-config/tsconfig.base.json',
    './node_modules/basalt-config/tsconfig.base.json',
  ])(
    'is extended by %s',
    async (specifier) => {
      await Bun.write(
        join(consumer, 'tsconfig.json'),
        JSON.stringify({ extends: specifier, files: ['index.ts'] }),
      )
      const { code, stdout } = await run([join(bin, 'tsc'), '-p', 'tsconfig.json', '--showConfig'])
      expect(code).toBe(0)
      const { compilerOptions } = JSON.parse(stdout)
      expect(compilerOptions).toHaveProperty('noUncheckedIndexedAccess', true)
      // A repo's choice, not the base's (README, "TypeScript").
      expect(compilerOptions).not.toHaveProperty('noPropertyAccessFromIndexSignature')
      expect(compilerOptions).not.toHaveProperty('exactOptionalPropertyTypes')
    },
    TIMEOUT_MS,
  )
})
