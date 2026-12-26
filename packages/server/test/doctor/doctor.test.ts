import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { FLAGS } from '../../src/doctor/flags.ts'
import { run } from '../../src/doctor/index.ts'

let root: string
let count = 0
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'doctor-'))
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const ENTRY = `import { createLifecycle } from 'basalt-server/lifecycle'
import { startTelemetry } from 'basalt-server/telemetry'
export const boot = [createLifecycle, startTelemetry]
`

type Fixture = { manifest?: Record<string, unknown>; files?: Record<string, string> }

/** A server directory that is clean until the case changes it. */
async function server({ manifest = {}, files = {} }: Fixture = {}): Promise<string> {
  const dir = join(root, `server-${count++}`)
  const base = { name: 'example-server', dependencies: { 'basalt-server': '1.0.0' } }
  await Bun.write(join(dir, 'package.json'), JSON.stringify({ ...base, ...manifest }, null, 2))
  for (const [path, text] of Object.entries({ 'src/index.ts': ENTRY, ...files })) {
    await Bun.write(join(dir, path), text)
  }
  return dir
}

/** What doctor prints for `dir`, the summary line aside. */
async function findings(dir: string, ...options: string[]): Promise<string[]> {
  const { stdout } = await run(['doctor', dir, ...options])
  return stdout.filter(
    (line) =>
      !line.startsWith('basalt-server doctor:') &&
      !line.startsWith('  allowed') &&
      !line.startsWith('strict: '),
  )
}

const NOT_STRICT = `strict: 0 of 5 on, missing: ${FLAGS.map((flag) => flag.id).join(', ')}`

const rule = (name: string) => (line: string) => line.includes(`: ${name}: `)

test('a server that uses what the package ships is clean, exit 0', async () => {
  const dir = await server()
  expect(await run(['doctor', dir])).toEqual({
    code: 0,
    stdout: ['basalt-server doctor: clean, 1 files scanned', NOT_STRICT],
    stderr: [],
  })
})

describe('config-direct', () => {
  const PRESET = JSON.stringify({ extends: ['./node_modules/basalt-server/oxlint.json'] })
  const message = (name: string) =>
    expect.stringContaining(`package.json:1: config-direct: ${name} extends a basalt-server preset`)

  test('a config that extends the preset with no basalt-config declared is one finding', async () => {
    const dir = await server({ files: { '.oxlintrc.json': PRESET, 'oxlint.other.json': PRESET } })
    expect(await findings(dir)).toEqual([message('.oxlintrc.json')])
  })

  test('basalt-config in any dependency section is clean', async () => {
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const dir = await server({
        manifest: { [section]: { 'basalt-server': '1.0.0', 'basalt-config': '2.0.0' } },
        files: { '.oxlintrc.json': PRESET },
      })
      expect(await findings(dir)).toEqual([])
    }
  })

  test('a config that extends no preset, or no config at all, is clean', async () => {
    expect(await findings(await server({ files: { '.oxlintrc.json': '{"rules": {}}' } }))).toEqual(
      [],
    )
    expect(await findings(await server())).toEqual([])
  })

  test('a chain through a local config and the strict preset is found', async () => {
    const dir = await server({
      files: {
        '.oxlintrc.json': '{"extends": ["./oxlint.base.json"]}',
        'oxlint.base.json': '{"extends": ["./node_modules/basalt-server/oxlint-strict.json"]}',
      },
    })
    expect(await findings(dir)).toEqual([message('.oxlintrc.json')])
  })

  test('the finding can be allowed with a reason', async () => {
    const dir = await server({
      manifest: {
        basaltServer: { doctor: { allow: { 'config-direct': 'the root installs basalt-config' } } },
      },
      files: { '.oxlintrc.json': PRESET },
    })
    expect(await findings(dir)).toEqual([])
  })

  test('a parent folder that declares basalt-config does not count', async () => {
    const dir = await server({ files: { '.oxlintrc.json': PRESET } })
    await Bun.write(
      join(dir, '..', 'package.json'),
      JSON.stringify({ devDependencies: { 'basalt-config': '2.0.0' } }),
    )
    expect(await findings(dir)).toEqual([message('.oxlintrc.json')])
  })
})

describe('local-telemetry', () => {
  test('an @opentelemetry import and an own OTLP fetch are findings with file:line', async () => {
    const dir = await server({
      files: {
        'src/trace.ts':
          "import { trace } from '@opentelemetry/api'\nawait fetch(`${base}/v1/traces`)\n",
      },
    })
    expect(await findings(dir)).toEqual([
      "src/trace.ts:1: local-telemetry: an @opentelemetry import: use trace, metrics and logs from 'basalt-server/telemetry'",
      "src/trace.ts:2: local-telemetry: an own OTLP client: startTelemetry from 'basalt-server/telemetry' exports, createOtlpSender sends an encoded body",
    ])
  })

  test('the package import, a comment and a handler that answers /v1/metrics are clean', async () => {
    const dir = await server({
      files: {
        'src/ok.ts': [
          "import { trace } from 'basalt-server/telemetry'",
          "// import { trace } from '@opentelemetry/api'",
          "const answers = (path: string) => path === '/v1/metrics'",
          '',
        ].join('\n'),
      },
    })
    expect(await findings(dir)).toEqual([])
  })
})

describe('local-signals', () => {
  test('process.on of a signal or fatal event is a finding', async () => {
    const dir = await server({
      files: {
        'src/stop.ts': 'process.on(\'SIGTERM\', stop)\nprocess.once("unhandledRejection", log)\n',
      },
    })
    const found = await findings(dir)
    expect(found.map((line) => line.slice(0, 33))).toEqual([
      'src/stop.ts:1: local-signals: own',
      'src/stop.ts:2: local-signals: own',
    ])
    expect(found[0]).toContain('SIGTERM')
    expect(found[0]).toContain("'basalt-server/lifecycle'")
  })

  test('process.once of an event named by a variable, and process.exit, are findings', async () => {
    const dir = await server({
      files: {
        'src/index.ts': [
          "import { createLifecycle } from 'basalt-server/lifecycle'",
          "import { startTelemetry } from 'basalt-server/telemetry'",
          "for (const signal of ['SIGTERM', 'SIGINT'] as const) {",
          '  process.once(signal, () => stop(signal))',
          '}',
          'process.exit(0)',
          'process.exitCode = 1',
          '',
        ].join('\n'),
      },
    })
    const found = (await findings(dir)).filter(rule('local-signals'))
    expect(found.map((line) => line.split(': ').slice(0, 2).join(': '))).toEqual([
      'src/index.ts:4: local-signals',
      'src/index.ts:6: local-signals',
    ])
    expect(found[0]).toContain("'basalt-server/lifecycle'")
  })

  test('a one-shot script under scripts/ is not checked for signals or exit, the same code under src/ is', async () => {
    const dir = await server({
      files: {
        'scripts/seed.ts': "process.on('SIGINT', stop)\nprocess.exit(1)\n",
        'src/seed.ts': 'process.exit(1)\n',
      },
    })
    expect(await findings(dir)).toEqual([
      expect.stringContaining('src/seed.ts:1: local-signals: process.exit outside the lifecycle'),
    ])
  })

  test('the entry stays checked when it is a file under scripts/', async () => {
    const dir = await server({
      files: { 'scripts/server.ts': `${ENTRY}process.on('SIGTERM', stop)\n` },
    })
    expect(await findings(dir, '--entry', 'scripts/server.ts')).toEqual([
      expect.stringContaining('scripts/server.ts:4: local-signals: own handling of SIGTERM'),
    ])
  })

  test("process.exit as the lifecycle's exit option is clean, beside another one it is not", async () => {
    const dir = await server({
      files: {
        'src/stop.ts': [
          'createLifecycle({ exit: (code) => process.exit(hung ? 0 : code) })',
          'createLifecycle({ exit: (code: number) => process.exit(code) })',
          'createLifecycle({ exit: code => process.exit(code) })',
          'createLifecycle({ exit: (code) => process.exit(code) }); process.exit(1)',
          'const onExit = (code: number) => process.exit(code)',
          '',
        ].join('\n'),
      },
    })
    expect((await findings(dir)).map((line) => line.split(': ')[0])).toEqual([
      'src/stop.ts:4',
      'src/stop.ts:5',
    ])
  })

  test('process.on of another event is clean', async () => {
    const dir = await server({ files: { 'src/exit.ts': "process.on('beforeExit', flush)\n" } })
    expect(await findings(dir)).toEqual([])
  })
})

describe('local-test-helper', () => {
  test('a local freePort, until, manualClock or fakeClock, and a spawn of initdb or pg_ctl', async () => {
    const dir = await server({
      files: {
        'test/helpers.ts': [
          'export async function freePort() { return 0 }',
          'export const until = async (check: () => boolean) => check()',
          'const manualClock = (start: string) => start',
          'function fakeClock() {}',
          "Bun.spawn(['initdb', '-D', dir])",
          'await $`pg_ctl start`',
          '',
        ].join('\n'),
      },
    })
    const found = await findings(dir)
    expect(found).toHaveLength(6)
    expect(found.every(rule('local-test-helper'))).toBe(true)
    expect(found[0]).toContain("import { freePort } from 'basalt-server/test'")
    expect(found[3]).toContain("import { manualClock } from 'basalt-server/test'")
    expect(found[4]).toContain('startTestDatabase')
  })

  test('an import, a call, a variable named until and a spawn of another program are clean', async () => {
    const dir = await server({
      files: {
        'test/ok.ts': [
          "import { freePort, until } from 'basalt-server/test'",
          'const port = await freePort()',
          'const deadline = performance.now() + 10',
          'const until2 = performance.now() + 10',
          'const until = performance.now() + 10',
          "Bun.spawn(['git', 'status'])",
          '',
        ].join('\n'),
      },
    })
    expect(await findings(dir)).toEqual([])
  })
})

describe('local-plugin', () => {
  test('@elysiajs/bearer and @elysiajs/opentelemetry in package.json are findings on their line', async () => {
    const dir = await server({
      manifest: {
        dependencies: { '@elysiajs/bearer': '1.0.0', 'basalt-server': '1.0.0' },
        devDependencies: { '@elysiajs/opentelemetry': '1.0.0' },
      },
    })
    expect(await findings(dir)).toEqual([
      "package.json:4: local-plugin: @elysiajs/bearer is a dependency: bearer() from 'basalt-server/elysia'",
      "package.json:8: local-plugin: @elysiajs/opentelemetry is a dependency: requestSpan() from 'basalt-server/elysia'",
    ])
  })

  test('other @elysiajs packages are clean', async () => {
    const dir = await server({
      manifest: { dependencies: { '@elysiajs/cors': '1.0.0', 'basalt-server': '1.0.0' } },
    })
    expect(await findings(dir)).toEqual([])
  })
})

const VERSIONS: Record<string, string> = JSON.parse(
  await Bun.file(resolve(import.meta.dir, '../../versions.json')).text(),
)
const elysia = VERSIONS['elysia'] ?? ''
const effect = VERSIONS['effect'] ?? ''

const TOOLS: { sets: Record<string, string>[] } = JSON.parse(
  await Bun.file(resolve(import.meta.dir, '../../effect-tools.json')).text(),
)
/** The first supported set of `@effect/tsgo`, oxlint and tsgolint, with the base they come from. */
const trio: Record<string, string> = { ...TOOLS.sets[0], 'basalt-config': '2.0.0' }

describe('pin', () => {
  test('another version, a range and a tag are findings in dependencies, devDependencies and overrides', async () => {
    const dir = await server({
      manifest: {
        dependencies: { 'basalt-server': '1.0.0', elysia: '1.0.0' },
        devDependencies: { elysia: `^${elysia}` },
        overrides: { elysia: 'latest' },
      },
    })
    const found = await findings(dir)
    expect(found.map((line) => line.split(': ').slice(0, 2).join(': '))).toEqual([
      'package.json:5: pin',
      'package.json:8: pin',
      'package.json:11: pin',
    ])
    expect(found[0]).toContain(`differs from versions.json: pin exactly "${elysia}"`)
    expect(found[1]).toContain('is a range, not')
    expect(found[2]).toContain('is a range, not')
  })

  test('the listed version, and a package the server does not use, are clean', async () => {
    const dir = await server({
      manifest: { dependencies: { 'basalt-server': '1.0.0', elysia }, overrides: { elysia } },
    })
    expect(await findings(dir)).toEqual([])
  })
})

describe('bootstrap', () => {
  test('an entry file with neither import has both findings at line 1', async () => {
    const dir = await server({ files: { 'src/index.ts': 'console.log(1)\n' } })
    expect(await findings(dir)).toEqual([
      "src/index.ts:1: bootstrap-lifecycle: no use of 'basalt-server/lifecycle'",
      "src/index.ts:1: bootstrap-telemetry: no import of startTelemetry from 'basalt-server/telemetry'",
    ])
  })

  test('another export of basalt-server/telemetry is no bootstrap', async () => {
    const dir = await server({
      files: {
        'src/index.ts':
          "import { trace } from 'basalt-server/telemetry'\nimport { createLifecycle } from 'basalt-server/lifecycle'\n",
      },
    })
    expect((await findings(dir)).map((line) => line.split(': ')[1])).toEqual([
      'bootstrap-telemetry',
    ])
  })

  test('a bootstrap in a module the entry file imports counts', async () => {
    const dir = await server({
      files: {
        'src/index.ts':
          "import { start } from './boot/start'\nimport { createLifecycle } from 'basalt-server/lifecycle'\n",
        'src/boot/start.ts':
          "import { startTelemetry } from 'basalt-server/telemetry'\nexport const start = startTelemetry\n",
        'src/unused.ts': "import { startTelemetry } from 'basalt-server/telemetry'\n",
      },
    })
    expect(await findings(dir)).toEqual([])
  })

  test('a commented-out import is no bootstrap, and no module to follow', async () => {
    const dir = await server({
      files: {
        'src/index.ts': [
          "import { createLifecycle } from 'basalt-server/lifecycle'",
          "// import { startTelemetry } from 'basalt-server/telemetry'",
          '/*',
          " * import { startTelemetry } from 'basalt-server/telemetry'",
          ' */',
          "// import './old'",
          '',
        ].join('\n'),
        'src/old.ts': "import { startTelemetry } from 'basalt-server/telemetry'\n",
      },
    })
    expect((await findings(dir)).map((line) => line.split(': ')[1])).toEqual([
      'bootstrap-telemetry',
    ])
  })

  test('a comment after code or in the middle of a line is no bootstrap either', async () => {
    const dir = await server({
      files: {
        'src/index.ts': [
          "import { createLifecycle } from 'basalt-server/lifecycle' // was: import { startTelemetry } from 'basalt-server/telemetry'",
          "const wrap = (fn: () => void) => fn /* import { startTelemetry } from 'basalt-server/telemetry' */",
          'wrap(() => {',
          '  /* the next line is no OTLP client',
          '  fetch(`${base}/v1/traces`) */',
          '})',
          '',
        ].join('\n'),
      },
    })
    expect(await findings(dir)).toEqual([
      "src/index.ts:1: bootstrap-telemetry: no import of startTelemetry from 'basalt-server/telemetry'",
    ])
  })

  test('a URL or a glob that contains a comment opener is code', async () => {
    const dir = await server({
      files: {
        'src/index.ts': ENTRY,
        'src/url.ts':
          "const url = 'https://example.com/a'; process.on('SIGINT', stop)\nconst glob = 'src/*'; process.on('SIGTERM', stop) // yes\n",
      },
    })
    expect((await findings(dir)).map((line) => line.slice(0, 22))).toEqual([
      'src/url.ts:1: local-si',
      'src/url.ts:2: local-si',
    ])
  })

  test('a specifier with a .js suffix reaches the .ts module', async () => {
    const dir = await server({
      files: {
        'src/index.ts':
          "import './boot.js'\nimport { createLifecycle } from 'basalt-server/lifecycle'\n",
        'src/boot.ts': "import { startTelemetry } from 'basalt-server/telemetry'\n",
      },
    })
    expect(await findings(dir)).toEqual([])
  })

  test('a .mjs specifier reaches the .mts module', async () => {
    const dir = await server({
      files: {
        'src/index.ts':
          "import './boot.mjs'\nimport { createLifecycle } from 'basalt-server/lifecycle'\n",
        'src/boot.mts': "import { startTelemetry } from 'basalt-server/telemetry'\n",
      },
    })
    expect(await findings(dir)).toEqual([])
  })

  test('a missing entry file is a finding, and --entry names another', async () => {
    const dir = await server({ files: { 'src/main.ts': ENTRY } })
    await Bun.$`rm ${join(dir, 'src/index.ts')}`
    expect(await findings(dir)).toEqual([
      'src/index.ts:1: bootstrap-lifecycle: entry file src/index.ts not found: set basaltServer.entry in package.json or pass --entry',
      'src/index.ts:1: bootstrap-telemetry: entry file src/index.ts not found: set basaltServer.entry in package.json or pass --entry',
    ])
    expect(await findings(dir, '--entry', 'src/main.ts')).toEqual([])
  })

  test('basaltServer.entry of package.json names the entry, and --entry wins over it', async () => {
    const dir = await server({
      manifest: { basaltServer: { entry: 'src/main.ts' } },
      files: { 'src/main.ts': ENTRY },
    })
    await Bun.$`rm ${join(dir, 'src/index.ts')}`
    expect(await findings(dir)).toEqual([])
    expect(await findings(dir, '--entry', 'src/other.ts')).toContainEqual(
      expect.stringContaining('entry file src/other.ts not found'),
    )
  })

  test('a basaltServer.entry that is no path is a misuse', async () => {
    const dir = await server({ manifest: { basaltServer: { entry: ['src/main.ts'] } } })
    const refused = {
      code: 2,
      stderr: ['basalt-server doctor: basaltServer.entry in package.json is no file path'],
    }
    expect(await run(['doctor', dir])).toMatchObject(refused)
    expect(await run(['doctor', dir, '--entry', 'src/index.ts'])).toMatchObject(refused)
  })
})

const allow = (value: Record<string, unknown>) => ({ basaltServer: { doctor: { allow: value } } })

describe('allow', () => {
  const stopper = { 'src/stop.ts': "process.on('SIGINT', stop)\n" }

  test('an allow with a reason hides the rule and prints the reason beside the summary', async () => {
    const dir = await server({
      manifest: allow({ 'local-signals': 'replays stored rows' }),
      files: stopper,
    })
    expect(await run(['doctor', dir])).toEqual({
      code: 0,
      stdout: [
        'basalt-server doctor: clean, 2 files scanned, 1 allowed',
        '  allowed local-signals: replays stored rows',
        NOT_STRICT,
      ],
      stderr: [],
    })
  })

  test('an allow without a reason is a finding and hides nothing', async () => {
    const dir = await server({ manifest: allow({ 'local-signals': ' ' }), files: stopper })
    const { code, stdout } = await run(['doctor', dir])
    expect(code).toBe(1)
    expect(stdout.some((line) => line.startsWith('src/stop.ts:1: local-signals: '))).toBe(true)
    expect(
      stdout.some(
        (line) =>
          line.includes('package.json:') &&
          line.includes(': allow: "local-signals" needs a reason'),
      ),
    ).toBe(true)
  })

  test('an allow that is not a string, and one that names no rule, are findings', async () => {
    const dir = await server({ manifest: allow({ pin: true, 'local-singals': 'typo' }) })
    const found = await findings(dir)
    expect(found).toHaveLength(2)
    expect(found.every(rule('allow'))).toBe(true)
  })
})

const PACKAGE = resolve(import.meta.dir, '../..')
const installed = async (path: string) => Bun.file(resolve(PACKAGE, path)).text()
/** The presets as a server has them under node_modules. */
const PRESETS = {
  'node_modules/basalt-server/oxlint.json': await installed('oxlint.json'),
  'node_modules/basalt-server/oxlint-effect.json': await installed('oxlint-effect.json'),
  'node_modules/basalt-config/oxlint.json': await installed('../basalt-config/oxlint.json'),
}
const config = (value: unknown) => JSON.stringify(value, null, 2)
const LINT_RULES = {
  'typescript/no-base-to-string': 'error',
  'typescript/no-unsafe-type-assertion': 'error',
}
const lintConfig = (extra: Record<string, unknown> = {}) =>
  config({
    extends: ['./node_modules/basalt-server/oxlint.json'],
    rules: LINT_RULES,
    ...extra,
  })
const TSCONFIG = config({
  compilerOptions: {
    exactOptionalPropertyTypes: true,
    noPropertyAccessFromIndexSignature: true,
  },
})
const EFFECT_LINT = {
  extends: [
    './node_modules/@effect/tsgo/oxlint-presets/recommended.json',
    './node_modules/basalt-server/oxlint-effect.json',
  ],
}

/** A server on which every flag is in effect, declaring `strict`, until the case changes it. */
const strictServer = ({
  strict = true,
  files = {},
  allowed,
  layout,
}: {
  strict?: unknown
  files?: Record<string, string>
  allowed?: Record<string, unknown>
  layout?: Record<string, unknown>
} = {}) =>
  server({
    manifest: {
      dependencies: { 'basalt-server': '1.0.0', effect },
      devDependencies: trio,
      basaltServer: {
        strict,
        ...(layout ? { layout } : {}),
        ...(allowed ? { doctor: { allow: allowed } } : {}),
      },
    },
    files: {
      ...PRESETS,
      'tsconfig.json': TSCONFIG,
      '.oxlintrc.json': lintConfig(),
      'oxlint.effect.json': config(EFFECT_LINT),
      'src/http/app.ts': 'export {}\n',
      'src/services/layer.ts': 'export {}\n',
      'src/core/notes.ts': 'export {}\n',
      ...files,
    },
  })

const output = async (dir: string) => (await run(['doctor', dir])).stdout
const strictLineOf = async (dir: string) => (await output(dir)).at(-1)

/** A server that declares `id` alone, once with it in effect and once with `broken` files. */
function flagCase(id: string, broken: Record<string, string>, why: string) {
  describe(`strict ${id}`, () => {
    const strict = { [id]: true }

    test('declared and in effect is clean and counted', async () => {
      const dir = await strictServer({ strict })
      expect(await run(['doctor', dir])).toMatchObject({ code: 0 })
      expect(await findings(dir)).toEqual([])
      expect(await strictLineOf(dir)).toStartWith('strict: 1 of 5 on, missing: ')
      expect(await strictLineOf(dir)).not.toContain(` ${id},`)
    })

    test('declared and not in effect is a finding that names the flag and why', async () => {
      const dir = await strictServer({ strict, files: broken })
      expect(await run(['doctor', dir])).toMatchObject({ code: 1 })
      expect(await findings(dir)).toContainEqual(
        expect.stringMatching(new RegExp(`^package\\.json:\\d+: strict: ${id} is declared, but `)),
      )
      expect((await findings(dir)).join('\n')).toContain(why)
      expect(await strictLineOf(dir)).toStartWith('strict: 0 of 5 on, missing: ')
    })
  })
}

const offIn = (rule: string, files: string[]) =>
  lintConfig({ overrides: [{ files, rules: { [rule]: 'off' } }] })

flagCase(
  'no-base-to-string',
  { '.oxlintrc.json': offIn('typescript/no-base-to-string', ['src/**']) },
  '.oxlintrc.json turns typescript/no-base-to-string off in src/**',
)
test('a lint rule an override lowers to a warning is not in effect', async () => {
  const dir = await strictServer({
    strict: { 'no-base-to-string': true },
    files: {
      '.oxlintrc.json': lintConfig({
        overrides: [{ files: ['src/**'], rules: { 'typescript/no-base-to-string': 'warn' } }],
      }),
    },
  })
  expect((await findings(dir)).join('\n')).toContain(
    '.oxlintrc.json lowers typescript/no-base-to-string to a warning in src/**',
  )
})

flagCase(
  'exactOptionalPropertyTypes',
  { 'tsconfig.json': config({ compilerOptions: {} }) },
  'tsconfig.json does not set it',
)
flagCase(
  'noPropertyAccessFromIndexSignature',
  {
    'tsconfig.json': config({
      extends: './tsconfig.base.json',
      compilerOptions: { noPropertyAccessFromIndexSignature: false },
    }),
    'tsconfig.base.json': TSCONFIG,
  },
  'tsconfig.json sets it to false',
)
flagCase(
  'effect',
  {
    'oxlint.effect.json': config({
      ...EFFECT_LINT,
      overrides: [{ files: ['src/services/**'], rules: { 'effecttsgo/global-fetch': 'off' } }],
    }),
  },
  'oxlint.effect.json turns effecttsgo/global-fetch off in src/services/**',
)
flagCase(
  'no-unsafe-type-assertion',
  { '.oxlintrc.json': lintConfig({ rules: {} }) },
  '.oxlintrc.json does not set typescript/no-unsafe-type-assertion to "error"',
)

describe('strict', () => {
  test('true with every flag in effect is clean and says so', async () => {
    const dir = await strictServer()
    expect(await output(dir)).toEqual([
      'basalt-server doctor: clean, 4 files scanned',
      'strict: 5 of 5 on',
    ])
  })

  test('true with one flag lacking exits 1 on the strict line of package.json', async () => {
    const dir = await strictServer({
      files: { 'tsconfig.json': config({ compilerOptions: { exactOptionalPropertyTypes: true } }) },
    })
    const { code, stdout } = await run(['doctor', dir])
    expect(code).toBe(1)
    const manifest = await Bun.file(join(dir, 'package.json')).text()
    const line = manifest.split('\n').findIndex((each) => each.includes('"strict"')) + 1
    expect(stdout[0]).toBe(
      `package.json:${line}: strict: noPropertyAccessFromIndexSignature is declared, but tsconfig.json does not set it`,
    )
    expect(stdout.at(-1)).toBe('strict: 4 of 5 on, missing: noPropertyAccessFromIndexSignature')
  })

  test('an absent block changes nothing but the line, whatever the configs lack', async () => {
    const dir = await server({ files: { 'tsconfig.json': '{}' } })
    expect(await output(dir)).toEqual(['basalt-server doctor: clean, 1 files scanned', NOT_STRICT])
  })

  test('a flag an object leaves out is missing, not a finding', async () => {
    const dir = await strictServer({
      strict: { 'no-base-to-string': true },
      files: { 'tsconfig.json': '{}' },
    })
    expect(await findings(dir)).toEqual([])
  })

  test('an unknown id, a value that is not true and another shape are findings', async () => {
    const dir = await strictServer({ strict: { 'no-shadow': true, effect: false } })
    expect((await findings(dir)).map((line) => line.split(': ').slice(1, 3).join(': '))).toEqual([
      'strict: "no-shadow" is no flag',
      'strict: "effect" is true or left out',
    ])
    for (const strict of [false, 'all', ['effect']]) {
      expect(await findings(await strictServer({ strict }))).toEqual([
        expect.stringContaining('strict: basaltServer.strict is true or an object of flag ids'),
      ])
    }
  })

  test('an allow lowers a flag under true, with its reason and on the line', async () => {
    const dir = await strictServer({
      files: {
        '.oxlintrc.json': lintConfig({ rules: { 'typescript/no-base-to-string': 'error' } }),
      },
      allowed: { 'strict:no-unsafe-type-assertion': '370 casts in src' },
    })
    expect(await output(dir)).toEqual([
      'basalt-server doctor: clean, 4 files scanned, 1 allowed',
      '  allowed strict:no-unsafe-type-assertion: 370 casts in src',
      'strict: 4 of 5 on, missing: no-unsafe-type-assertion, allowed: no-unsafe-type-assertion',
    ])
  })

  test('an allow of a flag in effect, of no flag, with paths or without a reason is a finding', async () => {
    const dir = await strictServer({
      files: { '.oxlintrc.json': lintConfig({ rules: {} }) },
      allowed: {
        'strict:effect': 'not needed',
        'strict:no-shadow': 'style',
        'strict:no-base-to-string': { reason: 'some files', paths: ['src'] },
        'strict:no-unsafe-type-assertion': ' ',
      },
    })
    const found = await findings(dir)
    expect(found.filter(rule('allow')).map((line) => line.split(': allow: ')[1])).toEqual([
      expect.stringContaining('"strict:effect" suppressed no finding'),
      expect.stringContaining('"strict:no-shadow" names no flag'),
      expect.stringContaining('"strict:no-base-to-string" needs a reason as a string'),
      expect.stringContaining('"strict:no-unsafe-type-assertion" needs a reason as a string'),
    ])
    expect(found.filter(rule('strict'))).toHaveLength(2)
  })

  test('a tsconfig chain resolves a package, an array and comments', async () => {
    const dir = await strictServer({
      files: {
        'tsconfig.json': `// the server's own
{
  "extends": ["some-config/base.json", "./strict"],
  "include": ["src/**/*"], /* a glob is no comment */
}`,
        'strict.json': config({ compilerOptions: { exactOptionalPropertyTypes: true } }),
        'node_modules/some-config/base.json': config({
          compilerOptions: { noPropertyAccessFromIndexSignature: true },
        }),
      },
    })
    expect(await strictLineOf(dir)).toBe('strict: 5 of 5 on')
  })

  test('a lint rule off in tests only stays on; with no preset the lint flags are off', async () => {
    const tests = await strictServer({
      files: {
        '.oxlintrc.json': offIn('typescript/no-unsafe-type-assertion', [
          '**/test/**',
          '**/*.test.ts',
        ]),
        'test/a.ts': 'export {}\n',
        'src/services/a.test.ts': 'export {}\n',
      },
    })
    expect(await strictLineOf(tests)).toBe('strict: 5 of 5 on')
    const bare = await strictServer({
      files: { '.oxlintrc.json': config({ rules: LINT_RULES }) },
    })
    expect((await findings(bare)).join('\n')).toContain(
      'no .oxlintrc*.json extends basalt-server/oxlint.json',
    )
  })

  test('effect asks every layout folder to be covered by a folder, not a list of files', async () => {
    const layout = { services: ['src/services', 'src/db'], core: 'src/domain' }
    const rules = JSON.parse(PRESETS['node_modules/basalt-server/oxlint-effect.json']).overrides
    const [core, services] = rules
    const covered = (files: string[]) =>
      config({
        ...EFFECT_LINT,
        overrides: [
          { ...services, files },
          { ...core, files: ['src/domain/**'] },
        ],
      })
    const folders = {
      'src/db/client.ts': 'export {}\n',
      'src/domain/note.ts': 'export {}\n',
    }
    const named = await strictServer({
      layout,
      files: { ...folders, 'oxlint.effect.json': covered(['src/db/**/*.ts']) },
    })
    expect(await findings(named)).toEqual([])
    const listed = await strictServer({
      layout,
      files: { ...folders, 'oxlint.effect.json': covered(['src/db/client.ts']) },
    })
    expect((await findings(listed)).join('\n')).toContain(
      "oxlint.effect.json does not cover src/db with the preset's services rules",
    )
    const bare = await strictServer({
      layout,
      files: {
        ...folders,
        'oxlint.effect.json': config({
          ...EFFECT_LINT,
          overrides: [{ ...services, files: ['src/db/**'] }, { files: ['src/domain/**'] }],
        }),
      },
    })
    expect((await findings(bare)).join('\n')).toContain(
      'does not cover src/domain with the import ban',
    )
  })

  test('effect is off while the preset is not extended', async () => {
    const dir = await strictServer({
      strict: { effect: true },
      files: { 'oxlint.effect.json': '{}' },
    })
    expect((await findings(dir)).filter(rule('strict'))).toEqual([
      expect.stringContaining(
        "effect is declared, but no oxlint config extends 'basalt-server/oxlint-effect.json'",
      ),
    ])
  })

  test('a tsconfig package is found through its exports; a config that cannot be read sets nothing', async () => {
    const dir = await strictServer({
      files: {
        'tsconfig.json': config({ extends: ['gone/base.json', 'broken.json', '@acme/config'] }),
        'node_modules/broken.json': '{ not json',
        'node_modules/@acme/config/package.json': config({ exports: { '.': './base.json' } }),
        'node_modules/@acme/config/base.json': TSCONFIG,
      },
    })
    expect(await strictLineOf(dir)).toBe('strict: 5 of 5 on')
  })

  test('effect is off without the dependency', async () => {
    const dir = await server({
      manifest: { basaltServer: { strict: { effect: true } } },
      files: PRESETS,
    })
    expect(await findings(dir)).toEqual([
      expect.stringContaining('effect is declared, but package.json does not declare effect'),
    ])
  })

  test('FLAGS.md lists the flags of the table, no more and no fewer', async () => {
    const page = await installed('src/doctor/FLAGS.md')
    const listed = [...page.matchAll(/^## `([^`]+)`/gm)].map((match) => match[1])
    expect(listed).toEqual(FLAGS.map((flag) => flag.id))
  })
})

describe('allow with paths', () => {
  const scripts = {
    'src/migrate.ts': 'process.exit(1)\n',
    'tools/seed.ts': 'process.exit(1)\n',
    'src/index.ts': `${ENTRY}process.on('SIGTERM', stop)\n`,
  }

  test('it hides the rule in the named files and directories only, and prints them', async () => {
    const dir = await server({
      manifest: allow({
        'local-signals': { reason: 'one-shot commands', paths: ['./src/migrate.ts', 'tools/'] },
      }),
      files: { ...scripts, 'scripts-old/a.ts': 'process.exit(1)\n' },
    })
    const { code, stdout } = await run(['doctor', dir])
    expect(code).toBe(1)
    expect(stdout.map((line) => line.split(': ').slice(0, 2).join(': '))).toEqual([
      'scripts-old/a.ts:1: local-signals',
      'src/index.ts:4: local-signals',
      'basalt-server doctor: 2 findings, 4 files scanned, 1 allowed',
      '  allowed local-signals in src/migrate.ts, tools: one-shot commands',
      NOT_STRICT.split(': ').slice(0, 2).join(': '),
    ])
  })

  test('a path that holds no scanned file is a finding', async () => {
    const dir = await server({
      manifest: allow({
        'local-signals': { reason: 'commands', paths: ['scripts', 'src/gone.ts'] },
      }),
      files: { 'scripts/seed.ts': 'process.exit(1)\n' },
    })
    expect(await findings(dir)).toEqual([
      expect.stringContaining(
        ': allow: "local-signals" allows "scripts", which suppressed no finding',
      ),
      expect.stringContaining(': allow: "local-signals" allows "src/gone.ts", which holds no'),
    ])
  })

  test('an entry without a reason or without a list of paths is a finding and hides nothing', async () => {
    for (const entry of [
      { paths: ['scripts'] },
      { reason: 'commands' },
      { reason: 'commands', paths: [] },
      { reason: 'commands', paths: 'scripts' },
      { reason: 'commands', paths: ['scripts', ''] },
      ['scripts'],
    ]) {
      const dir = await server({
        manifest: allow({ 'local-signals': entry }),
        files: { 'src/seed.ts': 'process.exit(1)\n' },
      })
      expect((await findings(dir)).map((line) => line.split(': ')[1])).toEqual([
        'allow',
        'local-signals',
      ])
    }
  })
})

describe('allow that suppresses nothing', () => {
  test('a string allow with no finding of its rule is a finding, and is not listed as allowed', async () => {
    const dir = await server({
      manifest: allow({ 'local-signals': 'replays stored rows' }),
      files: { 'src/clean.ts': 'export const ok = 1\n' },
    })
    const { code, stdout } = await run(['doctor', dir])
    expect(code).toBe(1)
    expect(stdout.at(-2)).toBe('basalt-server doctor: 1 finding, 2 files scanned')
    expect(await findings(dir)).toEqual([
      expect.stringMatching(
        /^package\.json:\d+: allow: "local-signals" suppressed no finding: delete the allow$/,
      ),
    ])
  })

  test('an allow path that suppressed no finding is a finding, and a used path still hides its rule', async () => {
    const dir = await server({
      manifest: allow({
        'local-signals': {
          reason: 'one-shot commands',
          paths: ['scripts/seed.ts', 'src/migrate.ts'],
        },
      }),
      files: {
        'scripts/seed.ts': 'process.exit(1)\n',
        'src/migrate.ts': 'process.exit(1)\n',
        'src/index.ts': ENTRY,
      },
    })
    const { code, stdout } = await run(['doctor', dir])
    expect(code).toBe(1)
    expect(stdout).toEqual([
      expect.stringContaining(
        ': allow: "local-signals" allows "scripts/seed.ts", which suppressed no finding',
      ),
      'basalt-server doctor: 1 finding, 3 files scanned, 1 allowed',
      '  allowed local-signals in src/migrate.ts: one-shot commands',
      NOT_STRICT,
    ])
  })
})

describe('local-lifecycle and local-telemetry', () => {
  test('a local drainListener and a local parseOtlpHeaders are findings with file:line', async () => {
    const dir = await server({
      files: {
        'src/listener.ts': [
          "import { createLifecycle } from 'basalt-server/lifecycle'",
          'export async function drainListener(server: { stop(): void }) {',
          '  server.stop()',
          '}',
          '',
        ].join('\n'),
        'src/telemetry.ts': [
          'export const parseOtlpHeaders = (value?: string) => ({ value })',
          '',
        ].join('\n'),
      },
    })
    expect(await findings(dir)).toEqual([
      "src/listener.ts:2: local-lifecycle: own drainListener: import { drainListener } from 'basalt-server/lifecycle'",
      "src/telemetry.ts:1: local-telemetry: own parseOtlpHeaders: import { parseOtlpHeaders } from 'basalt-server/telemetry'",
    ])
  })

  test('the package imports and a call of drainListener are clean', async () => {
    const dir = await server({
      files: {
        'src/listener.ts': [
          "import { drainListener } from 'basalt-server/lifecycle'",
          "import { parseOtlpHeaders } from 'basalt-server/telemetry'",
          'export const drain = (server: unknown) => drainListener(server as never)',
          "export const headers = () => parseOtlpHeaders(process.env['OTEL_EXPORTER_OTLP_HEADERS'])",
          '',
        ].join('\n'),
      },
    })
    expect(await findings(dir)).toEqual([])
  })
})

describe('effect-logging, local-request-span and local-logger', () => {
  const tracingOnly =
    "import { tracingLayer } from 'basalt-server/effect/tracing'\nexport const layer = tracingLayer\n"

  test('tracingLayer without loggingLayer is a finding at the import', async () => {
    const dir = await server({ files: { 'src/services/layer.ts': tracingOnly } })
    expect(await findings(dir)).toEqual([
      "src/services/layer.ts:1: effect-logging: tracingLayer without loggingLayer: Effect.log stays on the console; provide loggingLayer from 'basalt-server/effect/tracing' beside it (dropLogErrorMessages of 'basalt-server/telemetry' keeps error messages out of the records)",
    ])
  })

  test('a multi-line import is found at its first line', async () => {
    const dir = await server({
      files: {
        'src/services/layer.ts': [
          'export const x = 1',
          'import {',
          '  tracingLayer,',
          "} from 'basalt-server/effect/tracing'",
          '',
        ].join('\n'),
      },
    })
    expect(await findings(dir)).toEqual([
      "src/services/layer.ts:2: effect-logging: tracingLayer without loggingLayer: Effect.log stays on the console; provide loggingLayer from 'basalt-server/effect/tracing' beside it (dropLogErrorMessages of 'basalt-server/telemetry' keeps error messages out of the records)",
    ])
  })

  test('loggingLayer in the same file or in another is clean, and so is tracingLayer in a test only', async () => {
    const both = await server({
      files: {
        'src/services/layer.ts':
          "import { loggingLayer, tracingLayer } from 'basalt-server/effect/tracing'\nexport const layer = [tracingLayer, loggingLayer]\n",
      },
    })
    const split = await server({
      files: {
        'src/services/layer.ts': tracingOnly,
        'src/services/logs.ts':
          "import { loggingLayer } from 'basalt-server/effect/tracing'\nexport const logs = loggingLayer\n",
      },
    })
    const testOnly = await server({
      files: {
        'src/x.test.ts': tracingOnly,
        'test/support.ts': tracingOnly,
      },
    })
    expect(await findings(both)).toEqual([])
    expect(await findings(split)).toEqual([])
    expect(await findings(testOnly)).toEqual([])
  })

  test('a server span of your own is a finding', async () => {
    const dir = await server({
      files: {
        'src/a.ts': 'const KINDS = { server: SpanKind.SERVER }\n',
        'src/b.ts': 'const span = tracer.startSpan(name, { kind: SpanKind.SERVER }, parent)\n',
        'src/c.ts': 'const KINDS = {\n  server: OtelSpanKind.SERVER,\n}\n',
      },
    })
    expect(await findings(dir)).toEqual([
      "src/a.ts:1: local-request-span: a server span of your own: requestSpan from 'basalt-server/elysia' starts it before the handler, so the handler's spans and logs are its children",
      "src/b.ts:1: local-request-span: a server span of your own: requestSpan from 'basalt-server/elysia' starts it before the handler, so the handler's spans and logs are its children",
      "src/c.ts:2: local-request-span: a server span of your own: requestSpan from 'basalt-server/elysia' starts it before the handler, so the handler's spans and logs are its children",
    ])
  })

  test('a severity table of your own is a finding', async () => {
    const dir = await server({
      files: {
        'src/a.ts': 'const LEVELS = {\n  info: SeverityNumber.INFO,\n}\n',
        'src/b.ts':
          "const LEVELS = {\n  debug: { number: SeverityNumber.DEBUG, text: 'DEBUG' },\n}\n",
        'src/c.ts':
          'const LEVELS = {\n  info: { severityNumber: SeverityNumber.INFO, severityText: "INFO" },\n}\n',
        'src/d.ts': "const emit = (text: string) => log.emit(SeverityNumber.INFO, 'INFO', text)\n",
      },
    })
    expect(await findings(dir)).toEqual([
      "src/a.ts:2: local-logger: a log emitter of your own: createLog from 'basalt-server/telemetry' writes the console line and the record",
      "src/b.ts:2: local-logger: a log emitter of your own: createLog from 'basalt-server/telemetry' writes the console line and the record",
      "src/c.ts:2: local-logger: a log emitter of your own: createLog from 'basalt-server/telemetry' writes the console line and the record",
      "src/d.ts:1: local-logger: a log emitter of your own: createLog from 'basalt-server/telemetry' writes the console line and the record",
    ])
  })

  test('test files, a comparison and a single record emit are clean', async () => {
    const dir = await server({
      files: {
        'src/x.test.ts':
          'const a = { kind: SpanKind.SERVER }\nconst b = {\n  info: SeverityNumber.INFO,\n}\n',
        'test/span.ts': 'const a = { kind: SpanKind.SERVER }\n',
        'src/compare.ts': 'export const isServer = (span: Span) => span.kind === SpanKind.SERVER\n',
        'src/emit.ts': 'logger.emit({\n  severityNumber: SeverityNumber.ERROR,\n  body,\n})\n',
      },
    })
    expect(await findings(dir)).toEqual([])
  })

  test('each rule is allowed with a reason, and the summary counts it', async () => {
    const dir = await server({
      manifest: {
        basaltServer: {
          doctor: {
            allow: {
              'effect-logging': 'logs go to its own sink',
              'local-request-span': 'a client span kind table',
              'local-logger': 'a log shipper of its own',
            },
          },
        },
      },
      files: {
        'src/services/layer.ts': tracingOnly,
        'src/a.ts': 'const KINDS = { server: SpanKind.SERVER }\n',
        'src/b.ts': 'const LEVELS = {\n  info: SeverityNumber.INFO,\n}\n',
      },
    })
    const { code, stdout } = await run(['doctor', dir])
    expect(code).toBe(0)
    expect(stdout).toContain('basalt-server doctor: clean, 4 files scanned, 3 allowed')
    expect(stdout).toContain('  allowed effect-logging: logs go to its own sink')
    expect(stdout).toContain('  allowed local-request-span: a client span kind table')
    expect(stdout).toContain('  allowed local-logger: a log shipper of its own')
  })
})

describe('exit codes', () => {
  test('1 with findings, with a summary that counts them', async () => {
    const dir = await server({ files: { 'src/stop.ts': "process.on('SIGINT', stop)\n" } })
    const { code, stdout } = await run(['doctor', dir])
    expect(code).toBe(1)
    expect(stdout.at(-2)).toBe('basalt-server doctor: 1 finding, 2 files scanned')
  })

  test('2 when basalt-server is not a dependency', async () => {
    const dir = await server({ manifest: { dependencies: {} } })
    const { code, stdout, stderr } = await run(['doctor', dir])
    expect([code, stdout]).toEqual([2, []])
    expect(stderr[0]).toContain('basalt-server is not a dependency of')
  })

  test('2 for a missing directory, a missing or broken package.json, an unknown command and an option', async () => {
    const broken = await server()
    await Bun.write(join(broken, 'package.json'), '{')
    const bare = join(root, 'bare')
    await Bun.write(join(bare, 'src/index.ts'), '')
    const dir = await server()
    for (const argv of [
      ['doctor', join(root, 'absent')],
      ['doctor', bare],
      ['doctor', broken],
      ['check', dir],
      ['doctor', dir, '--fix'],
      ['doctor', dir, dir],
      ['doctor', dir, '--entry'],
    ]) {
      expect([argv, (await run(argv)).code]).toEqual([argv, 2])
    }
  })

  test('2 for a failure of its own, such as a directory it cannot read', async () => {
    if (process.getuid?.() === 0) return // root reads everything
    const dir = await server({ files: { 'src/deep/a.ts': '' } })
    await chmod(join(dir, 'src/deep'), 0o000)
    try {
      const { code, stderr } = await run(['doctor', dir])
      expect(code).toBe(2)
      expect(stderr).toHaveLength(1)
      expect(stderr[0]).toContain('basalt-server doctor: ')
    } finally {
      await chmod(join(dir, 'src/deep'), 0o755)
    }
  })

  test('the bin prints the lines and exits with the code', async () => {
    const dir = await server({ files: { 'src/stop.ts': "process.on('SIGINT', stop)\n" } })
    const cli = resolve(import.meta.dir, '../../src/cli.ts')
    const child = Bun.spawn([process.execPath, cli, 'doctor', dir], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    expect(code).toBe(1)
    expect(out).toContain('src/stop.ts:1: local-signals: ')
    const misuse = Bun.spawn([process.execPath, cli, 'nothing'], { stdout: 'pipe', stderr: 'pipe' })
    expect(await misuse.exited).toBe(2)
  })
})

/** Every path under `dir` with its bytes and modification time. */
async function snapshot(dir: string): Promise<Array<[string, string, number]>> {
  const names = await readdir(dir, { recursive: true })
  return Promise.all(
    names.toSorted().map(async (name): Promise<[string, string, number]> => {
      const path = join(dir, name)
      const info = await stat(path)
      return [name, info.isFile() ? await Bun.file(path).text() : '', info.mtimeMs]
    }),
  )
}

describe('read-only', () => {
  test('a run leaves the fixture directory byte-identical', async () => {
    const dir = await server({
      manifest: {
        overrides: { elysia: '^1.0.0' },
        ...allow({ pin: 'x' }),
      },
      files: {
        'src/stop.ts': "process.on('SIGINT', stop)\n",
        'node_modules/dep/index.ts': "process.on('SIGINT', stop)\n",
      },
    })
    const before = await snapshot(dir)
    expect((await run(['doctor', dir])).code).toBe(1)
    expect(await snapshot(dir)).toEqual(before)
  })
})

test('node_modules, dist and dot directories are not scanned', async () => {
  const dir = await server({
    files: {
      'node_modules/dep/index.ts': "process.on('SIGTERM', stop)\n",
      'dist/index.js': "process.on('SIGTERM', stop)\n",
      '.cache/index.ts': "process.on('SIGTERM', stop)\n",
    },
  })
  expect(await findings(dir)).toEqual([])
})

describe('effect', () => {
  const LINT = JSON.stringify({
    extends: [
      './node_modules/@effect/tsgo/oxlint-presets/recommended.json',
      './node_modules/basalt-server/oxlint-effect.json',
    ],
  })
  const FOLDERS = {
    'src/http/app.ts': 'export {}\n',
    'src/services/layer.ts': 'export {}\n',
    'src/core/notes.ts': 'export {}\n',
  }

  /** A server on Effect that is clean until the case changes it. */
  const effectServer = (fixture: Fixture & { dependencies?: Record<string, string> } = {}) =>
    server({
      manifest: {
        dependencies: {
          'basalt-server': '1.0.0',
          effect,
          '@effect/sql-pg': VERSIONS['@effect/sql-pg'],
          ...fixture.dependencies,
        },
        devDependencies: trio,
        ...fixture.manifest,
      },
      files: { 'oxlint.effect.json': LINT, ...FOLDERS, ...fixture.files },
    })

  test('a server that follows the standard is clean', async () => {
    expect(await findings(await effectServer())).toEqual([])
  })

  test('a server without effect is not checked', async () => {
    const dir = await server({ files: { 'oxlint.json': '{}' } })
    expect(await findings(dir)).toEqual([])
  })

  test('a server whose lint config does not extend the preset is a finding', async () => {
    const dir = await effectServer({ files: { 'oxlint.effect.json': '{"extends": []}' } })
    expect(await findings(dir)).toEqual([
      expect.stringContaining(
        "effect-preset: no oxlint config extends 'basalt-server/oxlint-effect.json'",
      ),
      expect.stringContaining(
        "effect-preset: no oxlint config extends a preset of '@effect/tsgo/oxlint-presets/'",
      ),
    ])
  })

  test('a preset reached through a base outside the folder counts as extended', async () => {
    const dir = await effectServer({
      files: { 'oxlint.effect.json': '{"extends": ["../shared.lint.json"]}' },
    })
    await Bun.write(join(dir, '..', 'shared.lint.json'), LINT)
    expect(await findings(dir)).toEqual([])
  })

  test('effect and every @effect package at another version than versions.json is a finding', async () => {
    const dir = await effectServer({
      dependencies: {
        effect: '4.1.0',
        '@effect/platform-bun': '4.1.0',
        '@effect/sql-pg': '^4.2.0',
      },
    })
    const found = await findings(dir)
    expect(found.every(rule('pin'))).toBe(true)
    expect(found.map((line) => line.split(': ')[2]?.split(' ')[0])).toEqual([
      'effect',
      '@effect/sql-pg',
      '@effect/platform-bun',
    ])
    expect(found[2]).toContain(`pin exactly "${VERSIONS['@effect/platform-bun'] ?? effect}"`)
  })

  test('the language service packages keep their own versions', async () => {
    const dir = await effectServer({
      manifest: {
        devDependencies: { ...trio, '@effect/language-service': '0.9.0' },
      },
    })
    expect(await findings(dir)).toEqual([])
  })

  test('a server without effect may pin drizzle-orm and an @effect package as it likes', async () => {
    const dir = await server({
      manifest: {
        dependencies: { 'basalt-server': '1.0.0', 'drizzle-orm': '0.44.0', '@effect/x': '1.0.0' },
      },
    })
    expect(await findings(dir)).toEqual([])
  })

  test('a missing layout folder is a finding that names the key', async () => {
    const dir = await effectServer()
    await rm(join(dir, 'src/http'), { recursive: true })
    expect(await findings(dir)).toEqual([
      expect.stringContaining('effect-layout: the edge folder src/http does not exist'),
    ])
  })

  test('another layout is clean when the lint config names its folders, a finding when it does not', async () => {
    const layout = {
      basaltServer: { layout: { services: ['src/db', 'src/jobs'], core: 'src/domain' } },
    }
    const files = {
      'src/db/client.ts': 'export {}\n',
      'src/jobs/run.ts': 'export {}\n',
      'src/domain/note.ts': 'export {}\n',
    }
    const bare = await effectServer({ manifest: layout, files })
    expect((await findings(bare)).map((line) => line.split(': ')[1])).toEqual([
      'effect-layout',
      'effect-layout',
      'effect-layout',
    ])
    const named = await effectServer({
      manifest: layout,
      files: {
        ...files,
        '.oxlintrc.json': JSON.stringify({
          overrides: [{ files: ['src/db/**', 'src/jobs/**', 'src/domain/**'] }],
        }),
      },
    })
    expect(await findings(named)).toEqual([])
  })

  test('a server whose core lives in another package names no core folder', async () => {
    const files = { 'src/http/app.ts': 'export {}\n', 'src/services/layer.ts': 'export {}\n' }
    for (const core of [[], '']) {
      const dir = await effectServer({ manifest: { basaltServer: { layout: { core } } }, files })
      await rm(join(dir, 'src/core'), { recursive: true })
      expect(await findings(dir)).toEqual([])
    }
    // Unset, a missing default core folder is no finding; one that is named still has to exist.
    const unset = await effectServer({ files })
    await rm(join(unset, 'src/core'), { recursive: true })
    expect(await findings(unset)).toEqual([])
    const named = await effectServer({
      manifest: { basaltServer: { layout: { core: 'src/domain' } } },
    })
    expect(await findings(named)).toEqual([
      expect.stringContaining('effect-layout: the core folder src/domain does not exist'),
    ])
  })

  test('a services folder is still required, and an empty services list is a finding', async () => {
    const dir = await effectServer()
    await rm(join(dir, 'src/services'), { recursive: true })
    expect(await findings(dir)).toEqual([
      expect.stringContaining('effect-layout: the services folder src/services does not exist'),
    ])
    const empty = await effectServer({ manifest: { basaltServer: { layout: { services: [] } } } })
    expect(await findings(empty)).toEqual([
      expect.stringContaining('basaltServer.layout.services is no folder or list of folders'),
    ])
  })

  test('a layout that is no folder list is a finding', async () => {
    const dir = await effectServer({ manifest: { basaltServer: { layout: { edge: [] } } } })
    expect(await findings(dir)).toEqual([
      expect.stringContaining(
        'effect-layout: basaltServer.layout.edge is no folder or list of folders',
      ),
    ])
  })

  test('the tsgo, oxlint and tsgolint versions must be a supported set', async () => {
    const mixed = await effectServer({
      manifest: { devDependencies: { ...trio, oxlint: '0.0.1' } },
    })
    const tsgo = trio['@effect/tsgo']
    const tsgolint = trio['oxlint-tsgolint']
    expect(await findings(mixed)).toEqual([
      expect.stringContaining(
        `effect-tools: @effect/tsgo ${tsgo}, oxlint 0.0.1, oxlint-tsgolint ${tsgolint} is not a supported set: @effect/tsgo ${tsgo}, oxlint ${trio['oxlint']}, oxlint-tsgolint ${tsgolint}`,
      ),
    ])
    const dropped = await effectServer({
      manifest: {
        devDependencies: {
          '@effect/tsgo': '0.74.1',
          'basalt-config': '2.0.0',
          oxlint: '1.95.0',
          'oxlint-tsgolint': '7.0.2009',
        },
      },
    })
    expect(await findings(dropped)).toEqual([expect.stringContaining('is not a supported set')])
    const loose = await effectServer({
      manifest: { devDependencies: { ...trio, oxlint: `^${trio['oxlint']}` } },
    })
    expect(await findings(loose)).toEqual([
      expect.stringContaining(`oxlint (not exact) ^${trio['oxlint']}`),
    ])
  })

  test('a tool left out is named', async () => {
    const dir = await effectServer({
      manifest: { devDependencies: { 'basalt-config': '2.0.0' } },
    })
    expect(await findings(dir)).toEqual([
      expect.stringContaining('effect-tools: @effect/tsgo, oxlint, oxlint-tsgolint not declared'),
    ])
  })

  test('an effect rule can be allowed with a reason, and not without a finding', async () => {
    const dir = await effectServer({
      manifest: {
        basaltServer: { doctor: { allow: { 'effect-preset': 'lint config lives in the parent' } } },
      },
      files: { 'oxlint.effect.json': '{}' },
    })
    expect(await findings(dir)).toEqual([])
    const clean = await effectServer({
      manifest: { basaltServer: { doctor: { allow: { 'effect-preset': 'not needed' } } } },
    })
    expect(await findings(clean)).toEqual([
      expect.stringContaining('"effect-preset" suppressed no finding'),
    ])
  })
})
