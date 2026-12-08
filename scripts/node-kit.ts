/**
 * `basalt-server/test/node` is a committed bundle, because Node runs no TypeScript under `node_modules`.
 * Without a flag this compares it with its source and fails on a difference; `--write` rewrites it.
 *
 * usage: bun scripts/node-kit.ts [--write]
 */
import { join, resolve } from 'node:path'

const KIT = 'src/test-kit'
const server = resolve(import.meta.dir, '..', 'packages', 'server')
const target = join(server, KIT, 'node.mjs')

// In the package directory: the bundle names its sources by their path from there.
const build = Bun.spawnSync(
  [process.execPath, 'build', `${KIT}/node.ts`, '--target=node', '--format=esm'],
  { cwd: server },
)
if (!build.success) {
  console.error(build.stderr.toString())
  process.exit(1)
}
const bundle = build.stdout.toString()

if (Bun.argv.includes('--write')) {
  await Bun.write(target, bundle)
} else if ((await Bun.file(target).text()) !== bundle) {
  console.error(`packages/server/${KIT}/node.mjs differs from its source: run make node-kit`)
  process.exit(1)
}
