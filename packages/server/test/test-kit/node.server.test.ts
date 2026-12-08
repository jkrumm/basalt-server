import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { findBinDir } from '../../src/test-kit/cluster.ts'

const PACKAGE = join(import.meta.dir, '../..')
const TIMEOUT_MS = 90_000

/** What a Playwright worker does, as a Node program: one cluster per way of stopping it. */
const PROGRAM = `
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { freePort, startTestCluster } from 'basalt-server/test/node'

const ready = (url) => execFileSync(join(process.env.PG_BIN_DIR, 'pg_isready'), ['-d', url])
if (!(await freePort())) throw new Error('no port')

const awaited = await startTestCluster()
ready(awaited.url)
await awaited.stop()

const atExit = await startTestCluster()
ready(atExit.url)
process.on('exit', () => {
  atExit.stopSync()
  console.log(JSON.stringify({ left: [awaited.dir, atExit.dir].filter(existsSync) }))
})
`

let scratch: string

/** The package as a consumer installs it: the packed tarball under `node_modules`. */
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'node-kit-'))
  const installed = join(scratch, 'node_modules', 'basalt-server')
  await mkdir(installed, { recursive: true })
  const tarball = join(scratch, 'package.tgz')
  await Bun.$`bun pm pack --filename ${tarball} --quiet`.cwd(PACKAGE).quiet()
  await Bun.$`tar -xzf ${tarball} -C ${installed} --strip-components=1`.quiet()
  await writeFile(join(scratch, 'program.mjs'), PROGRAM)
}, TIMEOUT_MS)

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true })
})

test(
  'a Node process imports the node entry and starts, queries and stops clusters',
  async () => {
    const node = Bun.which('node')
    if (!node) throw new Error('this test needs node on PATH')
    const child = Bun.spawn([node, 'program.mjs'], {
      cwd: scratch,
      env: { PATH: process.env['PATH'] ?? '', PG_BIN_DIR: await findBinDir() },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])

    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(JSON.parse(stdout)).toEqual({ left: [] })
  },
  TIMEOUT_MS,
)
