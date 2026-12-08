/**
 * `basalt-server doctor`: a read-only check, run in a server's own `make check`, that the server uses what this
 * package ships. It scans text, not syntax: a rule that needs a parser is not here. It writes no file, makes no
 * network call and starts no process.
 */
import { readdir } from 'node:fs/promises'
import { dirname, join, normalize, relative, resolve } from 'node:path'

export type Finding = { file: string; line: number; rule: string; message: string }
/** An exception of package.json: the whole rule, or with `paths` only the files and directories it names. */
export type Allowed = { rule: string; reason: string; paths?: string[] }
export type Report = {
  findings: Finding[]
  allowed: Allowed[]
  scanned: number
}

/** The directory or the command line cannot be checked: exit 2, not a finding. */
class Misuse extends Error {
  constructor(message: string) {
    super(`basalt-server doctor: ${message}`)
    this.name = 'Misuse'
  }
}

const USAGE = 'usage: basalt-server doctor [dir] [--entry <file>]'
const ENTRY = 'src/index.ts'
const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const EXACT = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/
const PIN_SECTIONS = ['dependencies', 'devDependencies', 'overrides']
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
]

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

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

async function diagnose(dir: string, entry = ENTRY): Promise<Report> {
  const root = resolve(dir)
  const manifestPath = join(root, 'package.json')
  if (!(await Bun.file(manifestPath).exists())) throw new Misuse(`no package.json in ${root}`)
  const text = await Bun.file(manifestPath).text()
  const manifest = record(parse(text))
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

  const entryPath = resolve(root, entry)
  const files = await sources(root)
  for (const [path, content] of files) {
    const file = relative(root, path)
    // A one-shot script under scripts/ exits with no lifecycle to drain, so local-signals does not check it; the entry does.
    const oneShot = covers('scripts', file) && path !== entryPath
    for (const [index, line] of content.split('\n').entries()) {
      for (const { rule, pattern, message } of LINE_RULES) {
        if (oneShot && rule === 'local-signals') continue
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
  for (const [name, want] of Object.entries(versions)) {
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

  const bootstrap = reachable(entryPath, files)
  const entryFile = relative(root, entryPath)
  const missing = files.has(entryPath) ? '' : `entry file ${entryFile} not found: pass --entry`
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

  const allowed: Report['allowed'] = []
  const rules = new Set(
    LINE_RULES.map((rule) => rule.rule).concat(
      'local-plugin',
      'pin',
      'bootstrap-telemetry',
      'bootstrap-lifecycle',
    ),
  )
  const named = ['package.json', ...[...files.keys()].map((path) => relative(root, path))]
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
    if (!rules.has(rule)) refuse(`"${rule}" is no rule id: ${[...rules].join(', ')}`)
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
  kept.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule),
  )
  return { findings: kept, allowed, scanned: files.size }
}

/** The lines doctor prints: a finding each as `file:line: rule-id: message`, the summary, then each allowed exception. */
function render({ findings, allowed, scanned }: Report): string[] {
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
