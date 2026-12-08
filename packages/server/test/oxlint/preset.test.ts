import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { EXPECTED, lintFixtures } from './lint.ts'

// Each case starts oxlint and tsgolint, which takes seconds on a loaded host.
const TIMEOUT_MS = 30_000

const packageDir = resolve(import.meta.dir, '../..')
const scratch: string[] = []
afterAll(async () => {
  await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })))
})

async function consumer(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'server-preset-'))
  scratch.push(dir)
  await mkdir(join(dir, 'node_modules'))
  await symlink(packageDir, join(dir, 'node_modules/basalt-server'))
  return dir
}

/** The `.oxlintrc.json` keys AGENTS.md tells a server with another edge folder to add. */
async function documentedOverride(): Promise<Record<string, unknown>> {
  const agents = await Bun.file(join(packageDir, 'AGENTS.md')).text()
  const lint = agents.split('\n## Lint\n')[1]?.split('\n## ')[0] ?? ''
  const block = [...lint.matchAll(/```json\n([\s\S]*?)```/g)].at(-1)?.[1]
  if (block === undefined) throw new Error('AGENTS.md: no json block under "## Lint"')
  return JSON.parse(block)
}

describe('the backend lint preset', () => {
  test(
    'fires each rule on its violation and is quiet on the allowed form',
    async () => {
      const { code, findings } = await lintFixtures(await consumer())
      expect(findings).toEqual(EXPECTED)
      expect(code).toBe(1)
    },
    TIMEOUT_MS,
  )

  test(
    'brings the base with it',
    async () => {
      const dir = await consumer()
      await Bun.write(join(dir, 'src/loose.ts'), 'export const loose: any = 1\n')
      const { findings } = await lintFixtures(dir)
      expect(findings).toContain('src/loose.ts typescript(no-explicit-any)')
    },
    TIMEOUT_MS,
  )

  test(
    "loads beside a plugin named basalt, as basalt-ui's is",
    async () => {
      const dir = await consumer()
      await Bun.write(
        join(dir, 'basalt-plugin.mjs'),
        "export default { meta: { name: 'basalt' }, rules: {} }\n",
      )
      const { findings, output } = await lintFixtures(dir, { jsPlugins: ['./basalt-plugin.mjs'] })
      expect(output).not.toContain('already registered')
      expect(findings).toEqual(EXPECTED)
    },
    TIMEOUT_MS,
  )

  test(
    'lets a server name another edge folder, as AGENTS.md writes it, and keeps telemetry out',
    async () => {
      const dir = await consumer()
      await Bun.write(
        join(dir, 'src/routes/notes.ts'),
        "import { trace } from '@opentelemetry/api'\nimport { Elysia } from 'elysia'\n\nexport const parts = [trace, Elysia]\n",
      )
      const { findings } = await lintFixtures(dir, await documentedOverride())
      expect(findings.filter((finding) => finding.startsWith('src/routes/'))).toEqual([
        'src/routes/notes.ts eslint(no-restricted-imports)',
      ])
    },
    TIMEOUT_MS,
  )
})
