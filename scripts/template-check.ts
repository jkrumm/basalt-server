/**
 * The template check: a server generated on the standard passes its own checks. It packs both packages, installs the
 * tarballs into a scratch project, runs the installed `basalt-server init`, points the generated server at the same
 * tarballs and installs it, then runs its `make check` and `doctor` (every strict flag on), boots it, probes `/health`, sends SIGTERM and
 * asserts a clean drain. Last it plants a violation in the generated source and asserts that the lint refuses it, so a
 * gate that went quiet cannot pass for a clean one.
 *
 * It needs the registry (the generated server's dependencies are installed) and, like `make check`, runs once per
 * change to the package: CI runs it as a job of its own, `make template-check` runs it here.
 *
 * usage: bun scripts/template-check.ts [--keep]   (--keep leaves the scratch directory and prints it)
 */
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { freePort, startServerProcess } from '../packages/server/src/test-kit/index.ts'
import { COOLDOWN_EXCLUDES, packPackages } from './pack-test.ts'

const ROOT = resolve(import.meta.dir, '..')
const NAME = 'template-probe'
const TOKEN = 'a'.repeat(32)

async function run(command: string[], cwd: string, env?: Record<string, string>) {
  const child = Bun.spawn(command, {
    cwd,
    env: { ...Bun.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, output: `${stdout}${stderr}`.trimEnd() }
}

/** The command's output when it passes; its exit code and output as the error when it does not. */
async function pass(step: string, command: string[], cwd: string) {
  console.log(`==> ${step}`)
  const result = await run(command, cwd)
  if (result.code !== 0) {
    throw new Error(`${step}: ${command.join(' ')} exited ${result.code}\n${result.output}`)
  }
  return result.output
}

/** A `basalt-config` version inside the peer range of `basalt-server` that npm does not serve. */
async function baseVersion(): Promise<string> {
  const manifest: unknown = await Bun.file(join(ROOT, 'packages/server/package.json')).json()
  const peers =
    typeof manifest === 'object' && manifest !== null && 'peerDependencies' in manifest
      ? manifest.peerDependencies
      : undefined
  const range =
    typeof peers === 'object' && peers !== null && 'basalt-config' in peers
      ? String(peers['basalt-config'])
      : ''
  const major = /\d+/.exec(range)?.[0]
  if (major === undefined) throw new Error('basalt-server has no peer range for basalt-config')
  return `${major}.999.0`
}

const scratch = await realpath(await mkdtemp(join(tmpdir(), 'basalt-template-')))
try {
  const tarballs: Record<string, string> = {}
  const packs = join(scratch, 'packs')
  await mkdir(packs)
  for await (const { manifest, tarball } of packPackages(
    [join(ROOT, 'packages/basalt-config'), join(ROOT, 'packages/server')],
    packs,
    { 'basalt-config': await baseVersion() },
  )) {
    tarballs[manifest.name] = tarball
  }
  const files = {
    'basalt-server': `file:${tarballs['basalt-server']}`,
    'basalt-config': `file:${tarballs['basalt-config']}`,
  }

  // The installed bin generates the server, as `bunx basalt-server init` does.
  const consumer = join(scratch, 'consumer')
  await Bun.write(
    join(consumer, 'package.json'),
    JSON.stringify({ private: true, dependencies: files }),
  )
  await pass('install the packed packages', ['bun', 'install', ...COOLDOWN_EXCLUDES], consumer)
  const server = join(scratch, NAME)
  await pass(
    'basalt-server init',
    [join(consumer, 'node_modules/.bin/basalt-server'), 'init', server, '--name', NAME],
    consumer,
  )
  const refused = await run(
    [join(consumer, 'node_modules/.bin/basalt-server'), 'init', server],
    consumer,
  )
  if (refused.code !== 2)
    throw new Error(`init into a non-empty directory exited ${refused.code}, want 2`)

  // The generated server takes the packed packages in place of the registry's.
  const manifestPath = join(server, 'package.json')
  const manifest = await Bun.file(manifestPath).json()
  manifest.dependencies['basalt-server'] = files['basalt-server']
  manifest.devDependencies['basalt-config'] = files['basalt-config']
  await Bun.write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  await pass('install the generated server', ['bun', 'install', ...COOLDOWN_EXCLUDES], server)

  const checked = await pass('make check', ['make', 'check'], server)
  // A gate that went quiet cannot pass for a clean one: the pin compare has to have run.
  if (!checked.includes('==> pin compare')) {
    throw new Error(`the generated server's check-fast did not run the pin compare:\n${checked}`)
  }
  console.log('    check-fast ran: pin compare')
  // Exit 0 is a report of nothing: a finding exits 1.
  const report = await pass(
    'doctor',
    [join(server, 'node_modules/.bin/basalt-server'), 'doctor', '.', '--entry', 'src/main.ts'],
    server,
  )
  if (!report.split('\n').includes('strict: 5 of 5 on')) {
    throw new Error(`a generated server does not start strict:\n${report}`)
  }

  console.log('==> boot, probe /health, SIGTERM')
  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response(null, { status: 204 }),
  })
  const process = await startServerProcess({
    entry: join(server, 'src/main.ts'),
    cwd: server,
    env: {
      API_TOKENS: `ci:${TOKEN}`,
      GIT_SHA: 'template-check',
      DATABASE_URL: `postgres://postgres@127.0.0.1:${await freePort()}/postgres`,
      UPSTREAM_URL: upstream.url.origin,
    },
  })
  try {
    const health = await process.health()
    const body: unknown = await health.json()
    if (health.status !== 200) {
      throw new Error(`/health answered ${health.status}: ${JSON.stringify(body)}`)
    }
    const exit = await process.stop()
    if (exit.code !== 0 || exit.stderr !== '' || !exit.stdout.includes('drained in')) {
      throw new Error(`the drain was not clean: exit ${exit.code}\n${exit.stdout}${exit.stderr}`)
    }
  } finally {
    process.kill()
    await upstream.stop(true)
  }

  console.log('==> a planted violation is refused')
  const planted = join(server, 'src/services/planted.ts')
  await Bun.write(
    planted,
    'export const planted = () => {\n  try {\n    return 1\n  } catch {\n    return 0\n  }\n}\n',
  )
  const refusal = await run(['make', 'check-fast'], server)
  await rm(planted)
  if (refusal.code === 0 || !refusal.output.includes('FAILED: Effect lint')) {
    throw new Error(
      `a try statement in src/services passed the gate (exit ${refusal.code}):\n${refusal.output}`,
    )
  }
  console.log('==> template check passed')
} finally {
  if (Bun.argv.includes('--keep')) console.log(`kept ${scratch}`)
  else await rm(scratch, { recursive: true, force: true })
}
