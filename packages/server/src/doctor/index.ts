/**
 * `basalt-server doctor`: a read-only check, run in a server's own `make check`, that the server uses what this
 * package ships. It scans text, not syntax: a rule that needs a parser is not here. It writes no file, makes no
 * network call and starts no process.
 */
import { readdir, stat } from 'node:fs/promises'
import { dirname, join, normalize, relative, resolve } from 'node:path'

import {
  lintConfig,
  parseJsonc,
  record,
  ruleFor,
  tsconfig,
  type Lint,
  type Override,
  type Severity,
} from './config.ts'
import { FLAGS, type Flag } from './flags.ts'

export type Finding = { file: string; line: number; rule: string; message: string }
/** An exception of package.json: the whole rule, or with `paths` only the files and directories it names. */
export type Allowed = { rule: string; reason: string; paths?: string[] }
export type Report = {
  findings: Finding[]
  allowed: Allowed[]
  scanned: number
  strict: Strict
}
/** The strict flags declared and in effect, those not, and those an allow lowers. */
export type Strict = { on: number; missing: string[]; allowed: string[] }

/** The directory or the command line cannot be checked: exit 2, not a finding. */
class Misuse extends Error {
  constructor(message: string) {
    super(`basalt-server doctor: ${message}`)
    this.name = 'Misuse'
  }
}

export const USAGE = 'usage: basalt-server doctor [dir] [--entry <file>]'
const ENTRY = 'src/index.ts'
const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const EXACT = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/
const PIN_SECTIONS = ['dependencies', 'devDependencies', 'overrides']
const EFFECT_PRESET = 'basalt-server/oxlint-effect.json'
/** The default layout the Effect lint preset covers: folders of the Elysia edge, the Effect services and the plain core. */
const DEFAULT_LAYOUT = { edge: ['src/http'], services: ['src/services'], core: ['src/core'] }
const LAYOUT_KEYS = Object.keys(DEFAULT_LAYOUT) as Array<keyof typeof DEFAULT_LAYOUT>
/** The packages of the Effect lint: its tools carry their own versions, `effect-tools.json` names the sets that work together. */
const TSGO_TRIO = ['@effect/tsgo', 'oxlint', 'oxlint-tsgolint']
const OXLINT_CONFIG = /^(?:\.oxlintrc|oxlint[\w.-]*)\.json$/
const PLUGINS = {
  '@elysiajs/bearer': "bearer() from 'basalt-server/elysia'",
  '@elysiajs/opentelemetry': "requestSpan() from 'basalt-server/elysia'",
}
const HELPERS: Record<string, string> = {
  freePort: 'freePort',
  until: 'until',
  manualClock: 'manualClock',
  fakeClock: 'manualClock',
}
/** A local declaration of one of `names`: a function, or a const, let or var bound to a function. */
const definesOf = (names: string[]) =>
  new RegExp(
    `(?:\\bfunction\\s*\\*?\\s+|\\b(?:const|let|var)\\s+)(${names.join('|')})\\b\\s*(?:\\(|=\\s*(?:async\\s*)?(?:\\(|function\\b|\\w+\\s*=>))`,
  )
const DEFINES = definesOf(Object.keys(HELPERS))

/** One finding per matching line, comments aside. */
const LINE_RULES: Array<{
  rule: string
  pattern: RegExp
  message: (match: RegExpExecArray) => string
  /** The rule does not read a test file (`*.test.*` or under a `test/` folder): a test may start a span or a record to drive the package. */
  skipTests?: boolean
}> = [
  {
    rule: 'local-telemetry',
    pattern: /\b(?:from|import|require)\b.*['"`]@opentelemetry\//,
    message: () =>
      "an @opentelemetry import: use trace, metrics and logs from 'basalt-server/telemetry'",
  },
  {
    rule: 'local-telemetry',
    pattern: /\bfetch\s*\(.*\/v1\/(?:traces|logs|metrics)\b/,
    message: () =>
      "an own OTLP client: startTelemetry from 'basalt-server/telemetry' exports, createOtlpSender sends an encoded body",
  },
  {
    rule: 'local-signals',
    pattern:
      /\bprocess\.(?:on|once|addListener)\(\s*['"`](SIGTERM|SIGINT|uncaughtException|unhandledRejection)['"`]/,
    message: (match) =>
      `own handling of ${match[1]}: createLifecycle from 'basalt-server/lifecycle' owns signals and fatal errors`,
  },
  {
    rule: 'local-signals',
    pattern: /\bprocess\.(?:on|once|addListener)\(\s*[A-Za-z_$]/,
    message: () =>
      "own handling of a signal or fatal event named by a variable: createLifecycle from 'basalt-server/lifecycle' owns signals and fatal errors",
  },
  {
    rule: 'local-signals',
    // `exit: (code) => process.exit(…)` is createLifecycle's own option, so the lifecycle still ends the process.
    pattern: /(?<!\bexit\s*:\s*(?:\([^()]*\)|\w+)\s*=>\s*)\bprocess\.exit\(/,
    message: () =>
      "process.exit outside the lifecycle: createLifecycle from 'basalt-server/lifecycle' ends the process",
  },
  {
    rule: 'local-test-helper',
    pattern: DEFINES,
    message: (match) =>
      `own ${match[1]}: import { ${HELPERS[match[1] ?? '']} } from 'basalt-server/test'${match[1] === 'freePort' ? " (in a Node process 'basalt-server/test/node')" : ''}`,
  },
  {
    rule: 'local-lifecycle',
    pattern: definesOf(['drainListener']),
    message: () => "own drainListener: import { drainListener } from 'basalt-server/lifecycle'",
  },
  {
    rule: 'local-telemetry',
    pattern: definesOf(['parseOtlpHeaders']),
    message: () =>
      "own parseOtlpHeaders: import { parseOtlpHeaders } from 'basalt-server/telemetry'",
  },
  {
    rule: 'local-test-helper',
    pattern: /^(?=.*(?:\b(?:spawn|exec)\w*|\$`))(?=.*['"`/ ](?:initdb|pg_ctl)\b)/,
    message: () =>
      "an own Postgres cluster: startTestDatabase from 'basalt-server/test' starts one (in a Node process, startTestCluster from 'basalt-server/test/node')",
  },
  {
    rule: 'local-request-span',
    // A kind written after `kind:` or `server:`; a test's comparison `span.kind === SpanKind.SERVER` has no colon.
    pattern: /\b(?:kind|server)\s*:\s*\w*SpanKind\.SERVER\b/,
    message: () =>
      "a server span of your own: requestSpan from 'basalt-server/elysia' starts it before the handler, so the handler's spans and logs are its children",
    skipTests: true,
  },
  {
    // A level name mapped to a SeverityNumber. A single record emit (`severityNumber: SeverityNumber.ERROR`) is no table.
    rule: 'local-logger',
    pattern:
      /\b(?:trace|debug|info|warn|warning|error|fatal)\s*:\s*(?:\{[^}]*?)?\w*SeverityNumber\.[A-Z]/,
    message: () =>
      "a log emitter of your own: createLog from 'basalt-server/telemetry' writes the console line and the record",
    skipTests: true,
  },
  {
    // A SeverityNumber passed beside its text.
    rule: 'local-logger',
    pattern: /\bSeverityNumber\.[A-Z]+\s*,\s*['"`](?:TRACE|DEBUG|INFO|WARN|ERROR|FATAL)['"`]/,
    message: () =>
      "a log emitter of your own: createLog from 'basalt-server/telemetry' writes the console line and the record",
    skipTests: true,
  },
]

/** A test file: named `*.test.*` or under a `test/` folder, relative to the checked directory. */
const isTestFile = (file: string) => /(?:^|\/)test\//.test(file) || /\.test\.[^/]*$/.test(file)

const TRACING_IMPORT = (name: string) =>
  new RegExp(
    `import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*['"]basalt-server\\/effect\\/tracing['"]`,
  )

/** `file` is `path` or lies under it, both relative to the checked directory. */
const covers = (path: string, file: string) => file === path || file.startsWith(`${path}/`)

/** The paths of an allow entry in the form findings name a file, undefined when it is no list of them. */
function allowPaths(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const paths = value.filter((path): path is string => typeof path === 'string' && path !== '')
  return paths.length === value.length
    ? paths.map((path) => normalize(path).replace(/\/$/, ''))
    : undefined
}

/**
 * Comments blanked, every line keeping its number: a block comment or a line comment that starts the file, a line or
 * follows whitespace. A `//` or `/*` glued to code (a URL, a glob) is left alone.
 */
const withoutComments = (text: string): string =>
  text.replace(/(^|\s)\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, (comment) => comment.replace(/[^\n]/g, ''))

async function sources(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>()
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true })
    await Promise.all(
      entries.map(async (entry) => {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name !== 'node_modules' && entry.name !== 'dist' && !entry.name.startsWith('.'))
            await walk(path)
        } else if (entry.isFile() && CODE.test(entry.name)) {
          files.set(path, withoutComments(await Bun.file(path).text()))
        }
      }),
    )
  }
  await walk(root)
  return files
}

/** The entry file and every file it reaches through relative imports: a server splits its bootstrap into modules. */
function reachable(entry: string, files: Map<string, string>): string {
  const seen = new Set<string>()
  const queue = [entry]
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    if (seen.has(path)) continue
    seen.add(path)
    for (const [, specifier] of files
      .get(path)
      ?.matchAll(/\b(?:from|import)\s*['"](\.[^'"]*)['"]/g) ?? []) {
      const base = resolve(dirname(path), specifier ?? '')
      const found = [
        base,
        `${base}.ts`,
        join(base, 'index.ts'),
        base.replace(/\.([cm]?)js$/, '.$1ts'),
      ].find((candidate) => files.has(candidate))
      if (found !== undefined) queue.push(found)
    }
  }
  return [...seen].map((path) => files.get(path) ?? '').join('\n')
}

type EffectChecks = {
  root: string
  manifest: Record<string, unknown>
  versions: Record<string, unknown>
  add: (file: string, line: number, rule: string, message: string) => void
  manifestLine: (section: string, name: string) => number
}

/** The packages versions.json pins for a server on Effect: `effect`, the `@effect/*` packages and the Drizzle driver. */
const isEffectFamily = (name: string) =>
  name === 'effect' || name === 'drizzle-orm' || name.startsWith('@effect/')

/** Tools of the Effect language service: they keep their own versions, `effect-tools.json` names the lint ones. */
const OWN_VERSIONS = new Set(['@effect/tsgo', '@effect/language-service'])

const isExactVersion = (value: unknown): value is string =>
  typeof value === 'string' && EXACT.test(value)

/** The folders a layout key names in `basaltServer.layout`: a string or a list, else the default. */
function layoutFolders(
  layout: Record<string, unknown>,
  key: keyof typeof DEFAULT_LAYOUT,
): string[] | undefined {
  const value = layout[key]
  if (value === undefined) return DEFAULT_LAYOUT[key]
  // A server whose core lives in another package says so: an empty name or list, for `core` only.
  if (key === 'core' && (value === '' || (Array.isArray(value) && value.length === 0))) return []
  const list = typeof value === 'string' ? [value] : value
  if (!Array.isArray(list) || list.length === 0) return undefined
  const folders = list.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
  return folders.length === list.length
    ? folders.map((folder) => normalize(folder).replace(/\/$/, ''))
    : undefined
}

const isDirectory = async (path: string) =>
  (await stat(path).catch(() => undefined))?.isDirectory() === true

/**
 * What a server on Effect keeps: its `effect` and `@effect/*` packages at the pinned versions, the lint preset
 * extended, the layout folders there, and the lint tools a supported set.
 */
async function effectChecks({
  root,
  manifest,
  versions,
  add,
  manifestLine,
}: EffectChecks): Promise<void> {
  const declared = (section: string) => record(manifest[section])
  // `@effect/*` moves at one version, the language service's tools at their own.
  const runtime = (name: string) =>
    name === 'effect' || (name.startsWith('@effect/') && !OWN_VERSIONS.has(name))
  for (const section of [...PIN_SECTIONS, 'peerDependencies']) {
    for (const [name, have] of Object.entries(declared(section))) {
      const want = versions[name] ?? (name.startsWith('@effect/') ? versions['effect'] : undefined)
      if (!runtime(name) || typeof have !== 'string' || typeof want !== 'string') continue
      // A versions.json entry is already checked above, in the sections it covers.
      if (name in versions && PIN_SECTIONS.includes(section)) continue
      if (have !== want) {
        add(
          'package.json',
          manifestLine(section, name),
          'pin',
          `${name} ${have} in ${section} differs from versions.json: pin exactly "${want}"`,
        )
      }
    }
  }

  const configs = await Promise.all(
    (await readdir(root))
      .filter((name) => OXLINT_CONFIG.test(name))
      .map(async (name) => ({ name, text: await Bun.file(join(root, name)).text() })),
  )
  const extended = (suffix: RegExp) =>
    configs.some(({ text }) => {
      const extendsList = record(parseJsonc(text))['extends']
      return (
        Array.isArray(extendsList) &&
        extendsList.some((entry) => typeof entry === 'string' && suffix.test(entry))
      )
    })
  if (!extended(/(?:^|\/)basalt-server\/oxlint-effect\.json$/)) {
    add(
      'package.json',
      1,
      'effect-preset',
      `no oxlint config extends '${EFFECT_PRESET}': add it to the config the Effect lint (effect-tsgo oxlint) runs`,
    )
  }
  if (!extended(/(?:^|\/)@effect\/tsgo\/oxlint-presets\/[\w-]+\.json$/)) {
    add(
      'package.json',
      1,
      'effect-preset',
      "no oxlint config extends a preset of '@effect/tsgo/oxlint-presets/': the Effect rules of basalt-server need its plugin",
    )
  }

  const layout = record(record(manifest['basaltServer'])['layout'])
  for (const key of LAYOUT_KEYS) {
    const folders = layoutFolders(layout, key)
    const line = manifestLine('layout', key)
    if (folders === undefined) {
      add(
        'package.json',
        line,
        'effect-layout',
        `basaltServer.layout.${key} is no folder or list of folders`,
      )
      continue
    }
    for (const folder of folders) {
      // The default core folder is optional: a server without one needs no layout key.
      if (key === 'core' && layout[key] === undefined && !(await isDirectory(join(root, folder)))) {
        continue
      }
      if (!(await isDirectory(join(root, folder)))) {
        add(
          'package.json',
          line,
          'effect-layout',
          `the ${key} folder ${folder} does not exist: name yours in basaltServer.layout.${key}`,
        )
      } else if (
        key !== 'edge' &&
        !DEFAULT_LAYOUT[key].includes(folder) &&
        !configs.some(({ text }) => text.includes(folder))
      ) {
        add(
          'package.json',
          line,
          'effect-layout',
          `${folder} is named in no oxlint config: the preset's overrides cover ${DEFAULT_LAYOUT[key].join(', ')} only, so restate them for it`,
        )
      }
    }
  }

  const sets: unknown = record(
    await Bun.file(new URL('../../effect-tools.json', import.meta.url)).json(),
  )['sets']
  const supported = (Array.isArray(sets) ? sets : []).map(record)
  const have = Object.fromEntries(
    TSGO_TRIO.map((name) => [
      name,
      PIN_SECTIONS.map((section) => declared(section)[name]).find((value) => value !== undefined),
    ]),
  )
  const line = manifestLine('devDependencies', '@effect/tsgo')
  const missing = TSGO_TRIO.filter((name) => have[name] === undefined)
  if (missing.length > 0) {
    add(
      'package.json',
      line,
      'effect-tools',
      `${missing.join(', ')} not declared: the Effect lint needs ${TSGO_TRIO.join(', ')} as a supported set`,
    )
  } else if (!supported.some((set) => TSGO_TRIO.every((name) => set[name] === have[name]))) {
    const asked = TSGO_TRIO.map(
      (name) => `${name} ${isExactVersion(have[name]) ? '' : '(not exact) '}${String(have[name])}`,
    ).join(', ')
    const known = supported
      .map((set) => TSGO_TRIO.map((name) => `${name} ${String(set[name])}`).join(', '))
      .join('; ')
    add('package.json', line, 'effect-tools', `${asked} is not a supported set: ${known}`)
  }
}

/** What a flag's proof reads: the checked directory, its manifest and the scanned files relative to it. */
type Proof = {
  root: string
  manifest: Record<string, unknown>
  files: string[]
  /** the findings so far: a flag that builds on another rule is off while that rule has one */
  findings: Finding[]
}

const TEST_FILE = /(?:^|\/)test\/|\.test\.tsx?$/
const PRESET = /(?:^|\/)basalt-server\/oxlint\.json$/
/** A preset of this package; each extends `oxlint.json`, which extends `../basalt-config/oxlint.json`. */
const ANY_PRESET = /(?:^|\/)basalt-server\/oxlint(?:-strict|-effect)?\.json$/
const EFFECT_LINT = /(?:^|\/)basalt-server\/oxlint-effect\.json$/
/** A name per package the core's import ban covers. */
const BANNED_IN_CORE = ['effect', 'elysia', '@effect/sql-pg', '@elysiajs/cors']

/**
 * The preset reads `../basalt-config/oxlint.json` beside itself, so `basalt-config` has to sit in the node_modules
 * of the folder that lints. Only the checked folder's manifest is read: a root's `basalt-config` does not count.
 */
async function configDirect(
  root: string,
  manifest: Record<string, unknown>,
  add: (file: string, line: number, rule: string, message: string) => void,
): Promise<void> {
  const direct = ['dependencies', 'devDependencies', 'peerDependencies'].some(
    (section) => 'basalt-config' in record(manifest[section]),
  )
  if (direct) return
  const [first] = await lintConfigs(root, OXLINT_CONFIG, ANY_PRESET)
  if (first === undefined) return
  add(
    'package.json',
    1,
    'config-direct',
    `${first.name} extends a basalt-server preset, which reads basalt-config beside it, and this package.json declares no basalt-config: add it to devDependencies, exactly pinned`,
  )
}

/** The lint configs of the checked directory whose chain reaches `preset`. */
async function lintConfigs(root: string, name: RegExp, preset: RegExp) {
  const names = (await readdir(root)).filter((each) => name.test(each))
  names.sort()
  const configs = await Promise.all(
    names.map(async (each) => ({ name: each, lint: await lintConfig(join(root, each)) })),
  )
  return configs.filter(({ lint }) => lint.reaches.some((path) => preset.test(path)))
}

const lowered = (config: string, rule: string, severity: Severity, override: Override) =>
  `${config} ${severity === 'off' ? `turns ${rule} off` : `lowers ${rule} to a warning`} in ${override.files.join(', ')}`

/** Why a compiler option is not in effect, undefined when it is. */
async function tsconfigWhy({ root }: Proof, key: string): Promise<string | undefined> {
  const config = await tsconfig(root)
  if (config === undefined) return 'there is no tsconfig.json at or above the checked directory'
  const option = config.options.get(key)
  if (option?.value === true) return undefined
  return option === undefined
    ? `${relative(root, config.file)} does not set it`
    : `${relative(root, option.file)} sets it to ${JSON.stringify(option.value)}`
}

/** Why a lint rule is not an error in every file but the tests, undefined when it is. */
async function oxlintWhy({ root, files }: Proof, rule: string): Promise<string | undefined> {
  const configs = await lintConfigs(root, /^\.oxlintrc[\w.-]*\.json$/, PRESET)
  if (configs.length === 0) return 'no .oxlintrc*.json extends basalt-server/oxlint.json'
  for (const { name, lint } of configs) {
    // A name no override of one file or folder matches: the top-level rule.
    if (ruleFor({ ...lint, overrides: [] }, rule, '').severity !== 'error') {
      return `${name} does not set ${rule} to "error"`
    }
    for (const file of files.filter((each) => !TEST_FILE.test(each))) {
      const { severity, override } = ruleFor(lint, rule, file)
      // A warning is below the error the flag asks for, as much as `off` is.
      if (severity !== 'error' && override) return lowered(name, rule, severity, override)
    }
  }
  return undefined
}

/** Whether `no-restricted-imports` of this value refuses effect and Elysia. */
function bansCore(value: unknown): boolean {
  const options = Array.isArray(value) ? value.slice(1).map(record) : []
  const regexes = options
    .flatMap((option) => [option['patterns']].flat().map(record))
    .flatMap(({ regex }) => (typeof regex === 'string' ? [new RegExp(regex)] : []))
  return BANNED_IN_CORE.every((name) => regexes.some((regex) => regex.test(name)))
}

/** The services rules of the preset this package ships: an override for another folder carries them all. */
async function servicesRules(): Promise<string[]> {
  const preset = await lintConfig(join(import.meta.dir, '..', '..', 'oxlint-effect.json'))
  const services = preset.overrides.find(({ files }) =>
    files.some((glob) => glob.includes('src/services/')),
  )
  return Object.keys(services?.rules ?? {})
}

type Failure = { rule: string; severity: Severity; override?: Override }

/**
 * Why `folder` is not under `check` in any Effect lint config, undefined when one covers it. The two probe names
 * match an override that names the folder, never one that lists its files.
 */
function uncovered(
  folder: string,
  files: string[],
  configs: Array<{ name: string; lint: Lint }>,
  what: string,
  check: (lint: Lint, file: string) => Failure | undefined,
): string | undefined {
  const probes = [
    join(folder, 'strict-probe.ts'),
    join(folder, 'strict-probe', 'strict-probe.ts'),
    ...files.filter(
      (file) => covers(folder, file) && /\.tsx?$/.test(file) && !TEST_FILE.test(file),
    ),
  ]
  let why = `no oxlint config extends '${EFFECT_PRESET}'`
  for (const { name, lint } of configs) {
    const failed = probes.map((file) => check(lint, file)).find((each) => each !== undefined)
    if (failed === undefined) return undefined
    why = failed.override
      ? lowered(name, failed.rule, failed.severity, failed.override)
      : `${name} does not cover ${folder} with ${what}: name it in an override's files`
  }
  return why
}

/** Why the Effect lint does not prove the whole layout, undefined when it does. */
async function effectWhy({ root, manifest, files, findings }: Proof): Promise<string | undefined> {
  const declared = ['dependencies', 'devDependencies', 'peerDependencies'].some(
    (section) => 'effect' in record(manifest[section]),
  )
  if (!declared) return 'package.json does not declare effect'
  const broken = findings.find(({ rule }) => rule === 'effect-preset' || rule === 'effect-layout')
  if (broken) return broken.message
  const configs = await lintConfigs(root, OXLINT_CONFIG, EFFECT_LINT)
  const layout = record(record(manifest['basaltServer'])['layout'])
  const rules = await servicesRules()
  for (const folder of layoutFolders(layout, 'services') ?? []) {
    const why = uncovered(folder, files, configs, "the preset's services rules", (lint, file) => {
      for (const rule of rules) {
        const { severity, override } = ruleFor(lint, rule, file)
        if (severity !== 'error') return { rule, severity, ...(override ? { override } : {}) }
      }
      return undefined
    })
    if (why) return why
  }
  for (const folder of layoutFolders(layout, 'core') ?? []) {
    // The default core folder is optional.
    if (layout['core'] === undefined && !(await isDirectory(join(root, folder)))) continue
    const why = uncovered(folder, files, configs, 'the import ban', (lint, file) => {
      const { severity, value } = ruleFor(lint, 'no-restricted-imports', file)
      return severity === 'error' && bansCore(value)
        ? undefined
        : { rule: 'the import ban', severity }
    })
    if (why) return why
  }
  return undefined
}

const WHY: Record<Flag['kind'], (proof: Proof, key: string) => Promise<string | undefined>> = {
  tsconfig: tsconfigWhy,
  oxlint: oxlintWhy,
  effect: effectWhy,
}

/** The flags `basaltServer.strict` declares; a value or a key it cannot mean is refused. */
function declaredFlags(
  manifest: Record<string, unknown>,
  refuse: (key: string, message: string) => void,
): readonly Flag[] {
  const strict = record(manifest['basaltServer'])['strict']
  if (strict === undefined) return []
  if (strict === true) return FLAGS
  if (typeof strict !== 'object' || strict === null || Array.isArray(strict)) {
    refuse('strict', 'basaltServer.strict is true or an object of flag ids, each true')
    return []
  }
  const ids = FLAGS.map((flag) => flag.id)
  return Object.entries(strict).flatMap(([id, value]) => {
    const flag = FLAGS.find((each) => each.id === id)
    if (flag === undefined) refuse(id, `"${id}" is no flag: ${ids.join(', ')}`)
    else if (value !== true) refuse(id, `"${id}" is true or left out`)
    else return [flag]
    return []
  })
}

/** The entry file `basaltServer.entry` of package.json names, else the default. */
function declaredEntry(manifest: Record<string, unknown>): string {
  const entry = record(manifest['basaltServer'])['entry']
  if (entry === undefined) return ENTRY
  if (typeof entry !== 'string' || entry === '')
    throw new Misuse('basaltServer.entry in package.json is no file path')
  return entry
}

async function diagnose(dir: string, entry?: string): Promise<Report> {
  const root = resolve(dir)
  const manifestPath = join(root, 'package.json')
  if (!(await Bun.file(manifestPath).exists())) throw new Misuse(`no package.json in ${root}`)
  const text = await Bun.file(manifestPath).text()
  const manifest = record(parseJsonc(text))
  const declared = (section: string) => record(manifest[section])
  if (
    !('basalt-server' in declared('dependencies')) &&
    !('basalt-server' in declared('devDependencies'))
  ) {
    throw new Misuse(`basalt-server is not a dependency of ${manifestPath}`)
  }

  const findings: Finding[] = []
  const add = (file: string, line: number, rule: string, message: string) =>
    findings.push({ file, line, rule, message })
  const lines = text.split('\n')
  /** The line of `name` under `section` in package.json, 1 when it is not found. */
  const manifestLine = (section: string, name: string) => {
    const start = lines.findIndex((line) => line.includes(`"${section}"`))
    return lines.findIndex((line, index) => index > start && line.includes(`"${name}"`)) + 1 || 1
  }

  // Read before --entry wins over it, so a malformed one is refused on every run.
  const declaredFile = declaredEntry(manifest)
  const entryPath = resolve(root, entry ?? declaredFile)
  const files = await sources(root)
  for (const [path, content] of files) {
    const file = relative(root, path)
    // A one-shot script under scripts/ exits with no lifecycle to drain, so local-signals does not check it; the entry does.
    const oneShot = covers('scripts', file) && path !== entryPath
    for (const [index, line] of content.split('\n').entries()) {
      for (const { rule, pattern, message, skipTests } of LINE_RULES) {
        if (oneShot && rule === 'local-signals') continue
        if (skipTests && isTestFile(file)) continue
        const match = pattern.exec(line)
        if (match) add(file, index + 1, rule, message(match))
      }
    }
  }
  for (const [name, use] of Object.entries(PLUGINS)) {
    for (const section of ['dependencies', 'devDependencies']) {
      if (name in declared(section))
        add(
          'package.json',
          manifestLine(section, name),
          'local-plugin',
          `${name} is a dependency: ${use}`,
        )
    }
  }

  const versions = record(await Bun.file(new URL('../../versions.json', import.meta.url)).json())
  const effectServer = ['dependencies', 'devDependencies', 'peerDependencies'].some(
    (section) => 'effect' in declared(section),
  )
  for (const [name, want] of Object.entries(versions)) {
    // The Effect packages are pinned for a server on Effect only: another server may use drizzle-orm by itself.
    if (!effectServer && isEffectFamily(name)) continue
    for (const section of PIN_SECTIONS) {
      const have = declared(section)[name]
      if (typeof have !== 'string' || have === want) continue
      const kind = EXACT.test(have) ? 'differs from' : 'is a range, not'
      add(
        'package.json',
        manifestLine(section, name),
        'pin',
        `${name} ${have} in ${section} ${kind} versions.json: pin exactly "${String(want)}"`,
      )
    }
  }

  if (effectServer) await effectChecks({ root, manifest, versions, add, manifestLine })
  await configDirect(root, manifest, add)

  // Judged over the whole server: tracingLayer in one file and loggingLayer in another is fine. Tests are not read.
  const served = [...files].filter(([path]) => !isTestFile(relative(root, path)))
  const tracing = TRACING_IMPORT('tracingLayer')
  const logging = TRACING_IMPORT('loggingLayer')
  if (!served.some(([, content]) => logging.test(content))) {
    for (const [path, content] of served) {
      const match = tracing.exec(content)
      if (match === null) continue
      add(
        relative(root, path),
        content.slice(0, match.index).split('\n').length,
        'effect-logging',
        "tracingLayer without loggingLayer: Effect.log stays on the console; provide loggingLayer from 'basalt-server/effect/tracing' beside it (dropLogErrorMessages of 'basalt-server/telemetry' keeps error messages out of the records)",
      )
    }
  }

  const bootstrap = reachable(entryPath, files)
  const entryFile = relative(root, entryPath)
  const missing = files.has(entryPath)
    ? ''
    : `entry file ${entryFile} not found: set basaltServer.entry in package.json or pass --entry`
  if (
    missing ||
    !/import\s*(?:type\s*)?\{[^}]*\bstartTelemetry\b[^}]*\}\s*from\s*['"]basalt-server\/telemetry['"]/.test(
      bootstrap,
    )
  ) {
    add(
      entryFile,
      1,
      'bootstrap-telemetry',
      missing || "no import of startTelemetry from 'basalt-server/telemetry'",
    )
  }
  if (missing || !/from\s*['"]basalt-server\/lifecycle['"]/.test(bootstrap)) {
    add(entryFile, 1, 'bootstrap-lifecycle', missing || "no use of 'basalt-server/lifecycle'")
  }

  const declaredStrict = declaredFlags(manifest, (key, message) =>
    add('package.json', manifestLine('basaltServer', key), 'strict', message),
  )
  const proof: Proof = {
    root,
    manifest,
    files: [...files.keys()].map((path) => relative(root, path)),
    findings,
  }
  const whys = await Promise.all(
    declaredStrict.map(async (flag) => ({
      id: flag.id,
      why: await WHY[flag.kind](proof, flag.key),
    })),
  )
  /** The declared flags not in effect, each with its finding: only an allow of that flag hides it. */
  const lacking = new Map<string, Finding>()
  // Under `true` the flag ids are written nowhere, and `"effect"` further down is the dependency.
  const everyFlag = record(manifest['basaltServer'])['strict'] === true
  for (const { id, why } of whys) {
    if (why === undefined) continue
    lacking.set(id, {
      file: 'package.json',
      line: everyFlag ? manifestLine('basaltServer', 'strict') : manifestLine('strict', id),
      rule: 'strict',
      message: `${id} is declared, but ${why}`,
    })
  }

  const allowed: Report['allowed'] = []
  const lowered = new Set<string>()
  const rules = new Set(
    LINE_RULES.map((rule) => rule.rule).concat(
      'local-plugin',
      'pin',
      'effect-preset',
      'effect-layout',
      'effect-tools',
      'effect-logging',
      'bootstrap-telemetry',
      'bootstrap-lifecycle',
    ),
  )
  const named = ['package.json', ...proof.files]
  /** Whether a finding of `rule` lies in `path` (any file when none is given): an allow that suppresses nothing is a finding. */
  const suppressed = (rule: string, path?: string) =>
    findings.some(
      (finding) => finding.rule === rule && (path === undefined || covers(path, finding.file)),
    )
  for (const [rule, value] of Object.entries(
    record(record(record(manifest['basaltServer'])['doctor'])['allow']),
  )) {
    const line = manifestLine('allow', rule)
    const refuse = (message: string) => add('package.json', line, 'allow', message)
    const scoped = typeof value === 'object' && value !== null
    const reason = scoped ? record(value)['reason'] : value
    const paths = scoped ? allowPaths(record(value)['paths']) : undefined
    if (rule.startsWith('strict:')) {
      const id = rule.slice('strict:'.length)
      if (!FLAGS.some((flag) => flag.id === id))
        refuse(`"${rule}" names no flag: ${FLAGS.map((flag) => flag.id).join(', ')}`)
      else if (typeof value !== 'string' || value.trim() === '')
        refuse(
          `"${rule}" needs a reason as a string: a flag is a configuration, so it takes no paths`,
        )
      else if (!lacking.has(id)) refuse(`"${rule}" suppressed no finding: delete the allow`)
      else {
        lowered.add(id)
        allowed.push({ rule, reason: value })
      }
    } else if (!rules.has(rule))
      refuse(`"${rule}" is no rule id: ${[...rules].join(', ')}, strict:<flag>`)
    else if (typeof reason !== 'string' || reason.trim() === '')
      refuse(`"${rule}" needs a reason: say why the server keeps it`)
    else if (scoped && paths === undefined)
      refuse(
        `"${rule}" needs paths: a list of files and directories, or only the reason as a string`,
      )
    else if (paths === undefined) {
      if (suppressed(rule)) allowed.push({ rule, reason })
      else refuse(`"${rule}" suppressed no finding: delete the allow`)
    } else {
      const live: string[] = []
      for (const path of paths) {
        if (!named.some((file) => covers(path, file)))
          refuse(`"${rule}" allows "${path}", which holds no scanned file`)
        else if (!suppressed(rule, path))
          refuse(`"${rule}" allows "${path}", which suppressed no finding`)
        else live.push(path)
      }
      if (live.length > 0) allowed.push({ rule, reason, paths: live })
    }
  }
  const kept = findings.filter(
    (finding) =>
      !allowed.some(
        ({ rule, paths }) =>
          rule === finding.rule && (paths?.some((path) => covers(path, finding.file)) ?? true),
      ),
  )
  kept.push(...[...lacking].flatMap(([id, finding]) => (lowered.has(id) ? [] : [finding])))
  kept.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule),
  )
  const on = declaredStrict.filter((flag) => !lacking.has(flag.id)).map((flag) => flag.id)
  const strict = {
    on: on.length,
    missing: FLAGS.map((flag) => flag.id).filter((id) => !on.includes(id)),
    allowed: FLAGS.map((flag) => flag.id).filter((id) => lowered.has(id)),
  }
  return { findings: kept, allowed, scanned: files.size, strict }
}

/** `strict: 3 of 5 on, missing: …, allowed: …`, printed on every run. */
function strictLine({ on, missing, allowed }: Strict): string {
  const list = (label: string, ids: string[]) =>
    ids.length > 0 ? `, ${label}: ${ids.join(', ')}` : ''
  return `strict: ${on} of ${FLAGS.length} on${list('missing', missing)}${list('allowed', allowed)}`
}

/** The lines doctor prints: a finding each as `file:line: rule-id: message`, the summary, each allowed exception, the strict line. */
function render({ findings, allowed, scanned, strict }: Report): string[] {
  const count =
    findings.length === 0
      ? 'clean'
      : `${findings.length} finding${findings.length === 1 ? '' : 's'}`
  const summary = `basalt-server doctor: ${count}, ${scanned} files scanned${allowed.length > 0 ? `, ${allowed.length} allowed` : ''}`
  return [
    ...findings.map(
      (finding) => `${finding.file}:${finding.line}: ${finding.rule}: ${finding.message}`,
    ),
    summary,
    ...allowed.map(
      ({ rule, reason, paths }) =>
        `  allowed ${rule}${paths ? ` in ${paths.join(', ')}` : ''}: ${reason}`,
    ),
    strictLine(strict),
  ]
}

/** `basalt-server <argv>`: the output and the exit code, 0 clean, 1 with findings, 2 on misuse. */
export async function run(
  argv: string[],
): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
  try {
    const [command, ...rest] = argv
    if (command !== 'doctor') throw new Misuse(USAGE)
    const positional: string[] = []
    let entry: string | undefined
    for (let index = 0; index < rest.length; index++) {
      const arg = rest[index] ?? ''
      if (arg === '--entry' && rest[index + 1] !== undefined) entry = rest[++index]
      else if (arg.startsWith('-')) throw new Misuse(`${arg} is not an option. ${USAGE}`)
      else positional.push(arg)
    }
    if (positional.length > 1) throw new Misuse(USAGE)
    const report = await diagnose(positional[0] ?? '.', entry)
    return { code: report.findings.length === 0 ? 0 : 1, stdout: render(report), stderr: [] }
  } catch (error) {
    const line = error instanceof Misuse ? error.message : `basalt-server doctor: ${String(error)}`
    return { code: 2, stdout: [], stderr: [line] }
  }
}
