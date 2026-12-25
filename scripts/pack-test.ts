/**
 * The pack test: packs every package, installs the tarballs into a scratch project outside the
 * workspace and imports every subpath of each `exports` map. A subpath that resolves in the
 * workspace but not from the tarball (a file `files` leaves out, a target that does not exist)
 * fails here, before a consumer meets it.
 *
 * usage: bun scripts/pack-test.ts [package-dir...]   (default: every directory under packages/)
 */
import { cp, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import { EXPECTED, lintFixtures } from '../packages/server/test/oxlint/lint.ts'

type Manifest = { name: string; exports?: unknown; bin?: unknown }

/** The import specifiers an `exports` map promises. */
export function specifiers({ name, exports }: Manifest): string[] {
  if (exports === undefined) throw new Error(`${name}: no exports map`)
  const keys =
    typeof exports === 'object' && exports !== null && !Array.isArray(exports)
      ? Object.entries(exports)
      : []
  // A string, an array or a map of conditions only is the root export in short form.
  if (!keys.some(([key]) => key.startsWith('.'))) return [name]
  return keys
    .filter(([, target]) => target !== null)
    .map(([key]) => {
      if (key.includes('*')) {
        throw new Error(`${name}: the pack test cannot enumerate the pattern export "${key}"`)
      }
      return `${name}${key.slice(1)}`
    })
}

/** The files a `bin` map promises, as paths inside the package. */
export function binTargets({ bin }: Manifest): string[] {
  if (typeof bin === 'string') return [bin]
  if (typeof bin !== 'object' || bin === null) return []
  return Object.values(bin).map(String)
}

async function readManifest(dir: string): Promise<Manifest> {
  const json: unknown = await Bun.file(join(dir, 'package.json')).json()
  if (typeof json !== 'object' || json === null || !('name' in json)) {
    throw new Error(`${dir}: package.json has no name`)
  }
  return {
    name: String(json.name),
    exports: 'exports' in json ? json.exports : undefined,
    bin: 'bin' in json ? json.bin : undefined,
  }
}

/** What the command printed; throws with it when the command fails. */
async function run(command: string[], cwd: string): Promise<string> {
  const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) {
    throw new Error(`${command.join(' ')} exited ${code}\n${stdout}${stderr}`.trim())
  }
  return stdout
}

/** The subdirectories only: a stray file such as `.DS_Store` is no package. */
export async function directories(parent: string): Promise<string[]> {
  const entries = await readdir(parent, { withFileTypes: true })
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(parent, entry.name))
    .toSorted()
}

export type Packed = { manifest: Manifest; tarball: string }

/** A copy of `dir` in `into` whose package.json says `version`; the workspace's own manifest stays as it is. */
async function copyAtVersion(dir: string, into: string, version: string): Promise<string> {
  await cp(dir, into, {
    recursive: true,
    filter: (source) => basename(source) !== 'node_modules',
  })
  const path = join(into, 'package.json')
  const json = await Bun.file(path).json()
  await Bun.write(path, `${JSON.stringify({ ...json, version }, null, 2)}\n`)
  return into
}

/**
 * Packs each package with `bun pm pack` into its own directory under `into`, an absolute path, and
 * yields it before the next one is packed. `versions` maps a package name to the version it is packed
 * at; a name it does not hold keeps the version in its own package.json.
 */
export async function* packPackages(
  packageDirs: string[],
  into: string,
  versions: Record<string, string> = {},
): AsyncGenerator<Packed> {
  for (const [index, dir] of packageDirs.entries()) {
    const manifest = await readManifest(dir)
    const version = versions[manifest.name]
    const source =
      version === undefined
        ? resolve(dir)
        : await copyAtVersion(dir, join(into, `source-${index}`), version)
    const out = join(into, `tarball-${index}`)
    await run(['bun', 'pm', 'pack', '--destination', out, '--quiet'], source)
    const [file] = await readdir(out)
    if (file === undefined) throw new Error(`${manifest.name}: bun pm pack wrote no tarball`)
    yield { manifest, tarball: join(out, file) }
  }
}

/** The preset's package, the base it takes as a peer, and the tools its consumer declares. */
/**
 * Bun 1.5.0 and its types are younger than the cooldown of `bunfig.toml` until 2026-12-26: a scratch install
 * that takes them passes this flag, per command and never in a bunfig. Drop it after that date.
 */
export const COOLDOWN_EXCLUDES = ['--minimum-release-age-excludes=@types/bun,bun-types']

const PRESET = 'basalt-server'
const BASE = 'basalt-config'
const LINT_TOOLS = ['oxlint', 'oxlint-tsgolint']

const TYPE_TOOLS = ['typescript', '@types/bun']

/** The versions this repo pins them at. */
async function rootPins(tools: string[]): Promise<Record<string, string>> {
  const root = await Bun.file(resolve(import.meta.dir, '..', 'package.json')).json()
  return Object.fromEntries(tools.map((tool) => [tool, String(root.devDependencies[tool])]))
}

/**
 * A version of the base inside the preset's peer range that npm does not serve: a copy the consumer did not
 * declare cannot pass for the tarball.
 */
export async function baseVersion(): Promise<string> {
  const manifest = await Bun.file(
    resolve(import.meta.dir, '..', 'packages', 'server', 'package.json'),
  ).json()
  const major = /\d+/.exec(String(manifest.peerDependencies[BASE]))?.[0]
  if (major === undefined) throw new Error(`${PRESET}: no peer range for ${BASE}`)
  return `${major}.999.0`
}

/**
 * oxlint resolves the preset and its base from the installed tarballs and finds what it should. Its
 * consumer declares the preset's package and the base, as a server does, and the preset's
 * `../basalt-config` has to be that one copy. No override: it would hide a second copy.
 */
async function lintInstalled(
  consumer: string,
  tarballs: Record<string, string>,
  linker: 'hoisted' | 'isolated',
): Promise<void> {
  await Bun.write(
    join(consumer, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { [PRESET]: tarballs[PRESET], [BASE]: tarballs[BASE] },
      devDependencies: await rootPins(LINT_TOOLS),
    }),
  )
  await run(['bun', 'install', ...COOLDOWN_EXCLUDES, '--linker', linker], consumer)
  const lint = await lintFixtures(consumer, {}, join(consumer, 'node_modules/.bin'))
  if (lint.code !== 1 || !Bun.deepEquals(lint.findings, EXPECTED)) {
    throw new Error(
      `${PRESET}/oxlint.json from the tarball: oxlint exited ${lint.code}\n${lint.output}`,
    )
  }
  // Without the tarball Bun installs the peer from npm, and the comparison below could not fail.
  if (tarballs[BASE] === undefined) throw new Error(`pack ${BASE} beside ${PRESET}`)
  const preset = await realpath(join(consumer, 'node_modules', PRESET))
  const read = await realpath(join(preset, '..', BASE))
  const declared = await realpath(join(consumer, 'node_modules', BASE))
  if (read !== declared) {
    throw new Error(
      `${PRESET}/oxlint.json under the ${linker} linker reads its own copy of ${BASE}: ${read}`,
    )
  }
}

/** The exit code of `command`: a non-zero code is the answer here, not a failure. */
async function exitCode(command: string[], cwd: string): Promise<number> {
  const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'pipe' })
  await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  return child.exited
}

/**
 * The installed `basalt-server` bin runs under `bun --no-install` from the tarball: exit 2 for a directory whose
 * package.json does not depend on it, exit 0 for one that bootstraps as the package says.
 */
async function doctorInstalled(consumer: string, scratch: string): Promise<void> {
  const bin = join(consumer, 'node_modules/.bin/basalt-server')
  const misuse = join(scratch, 'doctor-misuse')
  await Bun.write(
    join(misuse, 'package.json'),
    JSON.stringify({ name: 'misuse', dependencies: {} }),
  )
  const clean = join(scratch, 'doctor-clean')
  await Bun.write(
    join(clean, 'package.json'),
    JSON.stringify({ dependencies: { [PRESET]: '1.0.0' } }),
  )
  await Bun.write(
    join(clean, 'src/index.ts'),
    "import { createLifecycle } from 'basalt-server/lifecycle'\nimport { startTelemetry } from 'basalt-server/telemetry'\n",
  )
  const codes = {
    misuse: await exitCode(['bun', '--no-install', bin, 'doctor', misuse], consumer),
    clean: await exitCode(['bun', '--no-install', bin, 'doctor', clean], consumer),
  }
  const help = await exitCode(['bun', '--no-install', bin, '--help'], consumer)
  if (help !== 0) {
    throw new Error(`the installed ${PRESET} bin: --help exited ${help} (want 0)`)
  }
  if (codes.misuse !== 2 || codes.clean !== 0) {
    throw new Error(
      `the installed ${PRESET} bin: doctor exited ${codes.misuse} on misuse (want 2) and ${codes.clean} on a clean server (want 0)`,
    )
  }
}

/**
 * The installed `basalt-release` bin previews a repo with nothing to release: `dry` runs the shell script and the
 * plan from the tarball. The repo is its own origin.
 */
async function releaseInstalled(consumer: string, scratch: string): Promise<void> {
  const repo = join(scratch, 'release-repo')
  await Bun.write(join(repo, 'packages/thing/package.json'), JSON.stringify({ name: 'thing' }))
  for (const args of [
    ['init', '-q', '-b', 'master'],
    ['config', 'user.email', 'test@example.com'],
    ['config', 'user.name', 'test'],
    ['remote', 'add', 'origin', repo],
    ['add', '-A'],
    ['commit', '-qm', 'chore: base'],
  ]) {
    await run(['git', ...args], repo)
  }
  const bin = join(consumer, 'node_modules/.bin/basalt-release')
  const output = await run(['bun', '--no-install', bin, 'dry', 'thing'], repo)
  if (!output.includes('no release is due')) {
    throw new Error(`the installed ${BASE} bin: basalt-release dry printed\n${output}`)
  }
}

/** The tools basalt-config pins. A server declares them as devDependencies, so a production install must not hold them. */
async function pinnedTools(): Promise<string[]> {
  const manifest = await Bun.file(
    resolve(import.meta.dir, '..', 'packages', 'basalt-config', 'package.json'),
  ).json()
  // oxfmt and oxlint-tsgolint are no pins any more, and a peer of either must still fail the guard.
  return [...new Set([...Object.keys(manifest.toolPins), 'oxfmt', 'oxlint-tsgolint'])]
}

/**
 * A production install of a project that depends on the preset's package carries none of the
 * pinned tools: a peerDependency of basalt-config would be installed through it (about 80 MB).
 */
async function productionInstallLacksTools(
  consumer: string,
  tarballs: Record<string, string>,
): Promise<void> {
  await Bun.write(
    join(consumer, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { [PRESET]: tarballs[PRESET] },
      overrides: tarballs,
    }),
  )
  await run(['bun', 'install', ...COOLDOWN_EXCLUDES, '--production'], consumer)
  const present: string[] = []
  for (const tool of await pinnedTools()) {
    if (await Bun.file(join(consumer, 'node_modules', tool, 'package.json')).exists())
      present.push(tool)
  }
  if (present.length > 0) {
    throw new Error(`a production install of ${PRESET} holds ${present.join(', ')}`)
  }
}

/** `tsc` over one file of `source` in `consumer`, under the flags of the shipped base. */
async function typecheck(consumer: string, source: string): Promise<void> {
  await Bun.write(join(consumer, 'typecheck.ts'), source)
  await Bun.write(
    join(consumer, 'tsconfig.json'),
    JSON.stringify({
      extends: './node_modules/basalt-config/tsconfig.base.json',
      compilerOptions: { types: ['bun'] },
      files: ['typecheck.ts'],
    }),
  )
  await run(['bun', '--no-install', 'node_modules/typescript/bin/tsc', '-p', '.'], consumer)
}

/** The optional peers `basalt-server/test` loads: the in-memory SDK of `recordingTelemetry`, no exporter. */
const TEST_KIT_PEERS = ['context-async-hooks', 'core', 'sdk-logs', 'sdk-metrics', 'sdk-trace'].map(
  (name) => `@opentelemetry/${name}`,
)

/**
 * A server that records its telemetry in tests and exports none installs no OTLP exporter. Its compiler follows a
 * type import into the shipped source as it does a value import, so no module `basalt-server/test` reaches may
 * name one.
 */
async function testKitAlone(
  consumer: string,
  tarballs: Record<string, string>,
  pins: Record<string, string>,
): Promise<void> {
  await Bun.write(
    join(consumer, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: {
        ...Object.fromEntries(TEST_KIT_PEERS.map((name) => [name, pins[name]])),
        ...tarballs,
      },
      devDependencies: await rootPins(TYPE_TOOLS),
      overrides: tarballs,
    }),
  )
  // Hoisted: every installed package is at the top of node_modules, where the check below looks.
  await run(['bun', 'install', ...COOLDOWN_EXCLUDES, '--linker', 'hoisted'], consumer)
  const exporters = (await installedFrom(consumer, 'hoisted', '@opentelemetry')).filter((name) =>
    name.includes('exporter'),
  )
  if (exporters.length > 0) {
    throw new Error(`the test-kit consumer holds ${exporters.join(', ')}`)
  }
  await typecheck(consumer, "export * from 'basalt-server/test'\n")
}

/**
 * A server with no OpenAPI document typechecks and bundles `basalt-server/elysia` without `@elysia/openapi`, an
 * optional peer: the package ships TypeScript source, so the consumer's compiler and bundler read every import in it.
 */
async function elysiaWithoutOpenApi(consumer: string): Promise<void> {
  if (await Bun.file(join(consumer, 'node_modules/@elysia/openapi/package.json')).exists()) {
    throw new Error('the consumer holds @elysia/openapi: its typecheck would prove nothing')
  }
  await typecheck(consumer, "export { problemResponse } from 'basalt-server/elysia'\n")
  // Minified too: a bundler that folds constants follows more specifiers.
  for (const flags of [[], ['--minify']]) {
    await run(
      ['bun', 'build', 'typecheck.ts', '--target=bun', '--outdir=bundle', ...flags],
      consumer,
    )
  }
}

/** The optional peers of the Effect parts: `effect`, every `@effect/*` package and the Drizzle driver. */
function effectPins(pins: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(pins).filter(
      ([name]) => name === 'effect' || name === 'drizzle-orm' || name.startsWith('@effect/'),
    ),
  )
}

/** The optional peers `telemetry`, `test` and `elysia` load: the OpenTelemetry SDK, its exporters and `typebox`. */
function telemetryPins(pins: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(pins).filter(
      ([name]) => name === 'typebox' || name.startsWith('@opentelemetry/'),
    ),
  )
}

/** The packages of a scope the consumer holds: hoisted at the top of node_modules, isolated in its `.bun` store. */
async function installedFrom(
  consumer: string,
  linker: 'hoisted' | 'isolated',
  scope: string,
): Promise<string[]> {
  const modules = join(consumer, 'node_modules')
  if (linker === 'hoisted') {
    const names = await readdir(join(modules, scope))
    return names.map((name) => `${scope}/${name}`).toSorted()
  }
  // A store entry is `<scope>+<name>@<version>`, with a hash after it where peers differ.
  const entries = await readdir(join(modules, '.bun'))
  const names = entries
    .filter((entry) => entry.startsWith(`${scope}+`))
    .map((entry) => entry.slice(0, entry.indexOf('@', 1)).replace('+', '/'))
  return [...new Set(names)].toSorted()
}

/**
 * What a caller with its own OpenTelemetry SDK installs for `basalt-server/effect/tracing`: the entry's peers and what
 * those depend on. No exporter, no metric SDK, no context manager and no `typebox` comes with the package.
 */
const TRACING_PEERS = [
  'effect',
  '@effect/opentelemetry',
  '@opentelemetry/resources',
  '@opentelemetry/sdk-logs',
]
const TRACING_OPENTELEMETRY = ['api', 'core', 'resources', 'sdk-logs', 'semantic-conventions'].map(
  (name) => `@opentelemetry/${name}`,
)

async function tracingAlone(
  consumer: string,
  tarballs: Record<string, string>,
  pins: Record<string, string>,
  linker: 'hoisted' | 'isolated',
): Promise<void> {
  await Bun.write(
    join(consumer, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: {
        ...Object.fromEntries(TRACING_PEERS.map((name) => [name, pins[name]])),
        ...tarballs,
      },
      overrides: tarballs,
    }),
  )
  await run(['bun', 'install', ...COOLDOWN_EXCLUDES, '--linker', linker], consumer)
  const telemetry = await installedFrom(consumer, linker, '@opentelemetry')
  if (telemetry.join() !== TRACING_OPENTELEMETRY.join()) {
    throw new Error(`the tracing-only consumer (${linker}) holds ${telemetry.join(', ')}`)
  }
  const store = await readdir(join(consumer, 'node_modules', linker === 'hoisted' ? '' : '.bun'))
  if (store.some((entry) => entry === 'typebox' || entry.startsWith('typebox@'))) {
    throw new Error(`the tracing-only consumer (${linker}) holds typebox`)
  }
  await importAll(consumer, [`${PRESET}/effect/tracing`])
}

/** Imports every specifier from `consumer`'s own node_modules; throws naming each one that fails, with why. */
async function importAll(consumer: string, specifiers: string[]): Promise<void> {
  await Bun.write(
    join(consumer, 'import-all.ts'),
    `const failed: string[] = []
for (const specifier of ${JSON.stringify(specifiers)}) {
  try {
    await import(specifier)
  } catch (error) {
    failed.push(\`\${specifier}: \${error instanceof Error ? error.message : String(error)}\`)
  }
}
if (failed.length > 0) {
  console.error(failed.join('\\n'))
  process.exit(1)
}
`,
  )
  // --no-install: Bun must not fetch from npm what the tarballs fail to provide.
  await run(['bun', '--no-install', 'import-all.ts'], consumer)
}

/**
 * A server that takes `basalt-server/effect` alone installs `effect` and `elysia` and no other optional peer, so
 * nothing the subpath loads may need one: the other Effect peers belong to the subpaths that name them. The same
 * consumer imports the subpaths that need no optional peer at all.
 */
async function effectAlone(
  consumer: string,
  tarballs: Record<string, string>,
  pins: Record<string, string>,
): Promise<void> {
  await Bun.write(
    join(consumer, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { effect: pins.effect, elysia: pins.elysia, ...tarballs },
      overrides: tarballs,
    }),
  )
  // Hoisted: every installed package is at the top of node_modules, where the check below looks.
  await run(['bun', 'install', ...COOLDOWN_EXCLUDES, '--linker', 'hoisted'], consumer)
  // `typebox` is a peer of `elysia` itself, so it is there.
  for (const peer of Object.keys({ ...effectPins(pins), ...telemetryPins(pins) })) {
    if (peer === 'effect' || peer === 'typebox') continue
    if (await Bun.file(join(consumer, 'node_modules', peer, 'package.json')).exists()) {
      throw new Error(`the effect-only consumer holds ${peer}: its import would prove nothing`)
    }
  }
  await importAll(
    consumer,
    ['effect', 'env', 'lifecycle', 'process', 'sqlite', 'tokens'].map(
      (subpath) => `${PRESET}/${subpath}`,
    ),
  )
}

/** Returns the specifiers it imported; throws with every one that failed. */
export async function packTest(packageDirs: string[]): Promise<string[]> {
  const scratch = await mkdtemp(join(tmpdir(), 'pack-test-'))
  try {
    const tarballs: Record<string, string> = {}
    const imports: string[] = []
    const packed: Packed[] = []
    const versions = { [BASE]: await baseVersion() }
    for await (const entry of packPackages(packageDirs, scratch, versions)) {
      const { manifest, tarball } = entry
      packed.push(entry)
      tarballs[manifest.name] = `file:${tarball}`
      imports.push(...specifiers(manifest))
    }

    const consumer = join(scratch, 'consumer')
    // The consumer imports basalt-server/elysia and /effect, so it takes the pinned Elysia and Effect packages itself:
    // they are optional peers, and Bun no longer installs them for the consumer.
    const pins: Record<string, string> = await Bun.file(
      join(import.meta.dir, '../packages/server/versions.json'),
    ).json()
    await Bun.write(
      join(consumer, 'package.json'),
      // `overrides` makes a dependency between these packages resolve to the tarball, not npm.
      JSON.stringify({
        private: true,
        dependencies: {
          elysia: pins.elysia,
          ...effectPins(pins),
          ...telemetryPins(pins),
          ...tarballs,
        },
        devDependencies: await rootPins(TYPE_TOOLS),
        overrides: tarballs,
      }),
    )
    await run(['bun', 'install', ...COOLDOWN_EXCLUDES], consumer)
    await importAll(consumer, imports)
    if (imports.includes(`${PRESET}/effect`)) {
      await effectAlone(join(scratch, 'effect-consumer'), tarballs, pins)
    }
    if (imports.includes(`${PRESET}/effect/tracing`)) {
      for (const linker of ['hoisted', 'isolated'] as const) {
        await tracingAlone(join(scratch, `tracing-consumer-${linker}`), tarballs, pins, linker)
      }
    }
    if (imports.includes(`${PRESET}/test`)) {
      await testKitAlone(join(scratch, 'test-kit-consumer'), tarballs, pins)
    }
    const absent: string[] = []
    for (const { manifest } of packed) {
      for (const target of binTargets(manifest)) {
        if (!(await Bun.file(join(consumer, 'node_modules', manifest.name, target)).exists())) {
          absent.push(`${manifest.name}: bin ${target}`)
        }
      }
    }
    if (absent.length > 0) throw new Error(`the tarball lacks a bin target: ${absent.join(', ')}`)
    if (packed.some(({ manifest }) => manifest.name === BASE && binTargets(manifest).length > 0)) {
      await releaseInstalled(consumer, scratch)
    }
    if (PRESET in tarballs) {
      if (imports.includes(`${PRESET}/elysia`)) await elysiaWithoutOpenApi(consumer)
      if (
        packed.some(({ manifest }) => manifest.name === PRESET && binTargets(manifest).length > 0)
      ) {
        await doctorInstalled(consumer, scratch)
      }
      for (const linker of ['hoisted', 'isolated'] as const) {
        await lintInstalled(join(scratch, `lint-consumer-${linker}`), tarballs, linker)
      }
      await productionInstallLacksTools(join(scratch, 'production-consumer'), tarballs)
    }
    return imports
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..')
  const given = Bun.argv.slice(2)
  const dirs = given.length > 0 ? given : await directories(join(root, 'packages'))
  try {
    const imported = await packTest(dirs)
    console.log(`pack test: imported ${imported.join(', ')}`)
  } catch (error) {
    console.error(`pack test failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
