/**
 * What a Package.swift or an XcodeGen project.yml says about Swift 6 mode and warnings as errors, read as text: a lint
 * step may run where no Swift toolchain is. A form it cannot read is a finding, never a pass.
 */
import { dirname, join, posix } from 'node:path'

const MODE = 'Swift 6 mode'
const WARNINGS = 'warnings as errors'

type Range = readonly [start: number, end: number]

/** The source without comments, and the same without the text of strings; positions stay. */
function blank(source: string): { code: string; bare: string } {
  const token = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"/g
  const spaces = (text: string) => text.replace(/[^\n]/g, ' ')
  return {
    code: source.replace(token, (text) => (text.startsWith('/') ? spaces(text) : text)),
    bare: source.replace(token, (text) =>
      text.startsWith('/') ? spaces(text) : `"${spaces(text.slice(1, -1))}"`,
    ),
  }
}

/** A Swift source to read calls, arrays and constants from. */
class Source {
  readonly code: string
  readonly bare: string

  constructor(text: string) {
    ;({ code: this.code, bare: this.bare } = blank(text))
  }

  /** The end of the expression at start: its closing bracket, or the first stop character outside brackets. */
  private end(start: number, stop: string): number {
    let depth = 0
    for (let at = start; at < this.bare.length; at++) {
      const char = this.bare.charAt(at)
      if (depth === 0 && stop.includes(char)) return at
      if ('([{'.includes(char)) depth++
      else if (')]}'.includes(char) && --depth < 0) return at
    }
    return this.bare.length
  }

  /** The comma-separated parts inside the bracket at open. */
  parts(open: number): Range[] {
    const found: Range[] = []
    for (let at = open + 1; at < this.bare.length;) {
      const end = this.end(at, ',')
      if (this.bare.slice(at, end).trim()) found.push([at, end])
      if (this.bare[end] !== ',') break
      at = end + 1
    }
    return found
  }

  /** The labelled arguments of the call whose bracket is at open. */
  args(open: number): Map<string, Range> {
    return new Map(
      this.parts(open).flatMap(([start, end]) => {
        const label = /^\s*(\w+)\s*:/.exec(this.bare.slice(start, end))
        return label?.[1] ? [[label[1], [start + label[0].length, end] as const] as const] : []
      }),
    )
  }

  /** The value of a constant of the file. */
  private constant(name: string): Range | undefined {
    const found = new RegExp(`\\b(?:let|var)\\s+${name}\\b[^=\\n]*=\\s*`).exec(this.bare)
    if (!found) return undefined
    const start = found.index + found[0].length
    return [start, this.end(start, '\n;')]
  }

  /** The bracket of a literal array, given directly or as a constant; undefined for any other expression. */
  array([start, end]: Range): number | undefined {
    const text = this.bare.slice(start, end).trim()
    if (/^\w+$/.test(text)) {
      const value = this.constant(text)
      return value && !/^\w+$/.test(this.bare.slice(...value).trim())
        ? this.array(value)
        : undefined
    }
    const open = this.bare.indexOf('[', start)
    if (
      !text.startsWith('[') ||
      this.end(open + 1, '') !== start + this.bare.slice(start, end).trimEnd().length - 1
    )
      return undefined
    return open
  }

  /** The text of an expression followed by that of every constant it names. */
  resolved(range: Range | undefined, seen = new Set<string>()): string {
    if (!range) return ''
    const texts = [this.code.slice(...range)]
    for (const [name] of this.bare.slice(...range).matchAll(/\b[A-Za-z_]\w*\b/g)) {
      if (seen.has(name)) continue
      seen.add(name)
      texts.push(this.resolved(this.constant(name), seen))
    }
    return texts.join('\n')
  }

  /** The value of a plain string literal. */
  string(range: Range | undefined): string | undefined {
    return range && /^\s*"([^"\\]*)"\s*$/.exec(this.code.slice(...range))?.[1]
  }
}

const NO_SWIFT = ['binaryTarget', 'systemLibrary', 'plugin']
const COMPILED = ['target', 'executableTarget', 'testTarget', 'macro']

/** True where the target's folder is tracked and holds no Swift file: a C or Objective-C target takes no setting. */
function withoutSwift(
  folder: string,
  { name, path, files }: { name: string; path: string | undefined; files: string[] },
): boolean {
  const roots = ['Sources', 'Source', 'src', 'srcs', 'Tests']
  const folders = path === undefined ? roots.map((root) => `${root}/${name}`) : [path]
  const own = folders.flatMap((each) => {
    const prefix = posix.join(folder, each, '/')
    return files.filter((file) => prefix === './' || file.startsWith(prefix))
  })
  return own.length > 0 && !own.some((file) => file.endsWith('.swift'))
}

/** What each target of a Package.swift lacks. files are the tracked paths, path is the manifest among them. */
export function packageFindings(path: string, text: string, files: string[]): string[] {
  const source = new Source(text)
  const call = /\bPackage\s*\(/.exec(source.bare)
  if (!call) return ['no Package( call to read']
  const args = source.args(call.index + call[0].length - 1)
  const tools = Number(/^\s*\/\/\s*swift-tools-version\s*:\s*(\d+)/m.exec(text)?.[1] ?? 0)
  const modes = args.get('swiftLanguageModes') ?? args.get('swiftLanguageVersions')
  const packageMode = modes ? /\.v[6-9]\b|"[6-9]/.test(source.resolved(modes)) : tools >= 6
  const targets = args.get('targets')
  const open = targets && source.array(targets)
  if ((targets && open === undefined) || /\bpackage\.targets\s*(?:\+?=|\.)/.test(source.bare))
    return ['targets is no plain array in the Package( call, so its settings cannot be read']
  if (open === undefined) return []
  return source.parts(open).flatMap(([start, end]) => {
    const head = /^\s*\.(\w+)\s*\(/.exec(source.bare.slice(start, end))
    const kind = head?.[1] ?? ''
    if (NO_SWIFT.includes(kind)) return []
    if (!head || !COMPILED.includes(kind))
      return [`a target cannot be read: ${source.code.slice(start, end).trim().split('\n')[0]}`]
    const target = source.args(start + head[0].length - 1)
    const named = target.get('name') ?? [start, start]
    const name = source.string(named) ?? source.code.slice(...named).trim()
    if (withoutSwift(dirname(path), { name, path: source.string(target.get('path')), files }))
      return []
    const settings = source.resolved(target.get('swiftSettings'))
    const own = /\.swiftLanguageMode\(\s*\.v(\d+)/.exec(settings)?.[1]
    return missing(name, {
      mode: own ? Number(own) >= 6 : packageMode,
      modeFix: 'swiftLanguageModes: [.v6]',
      warnings: /\.treatAllWarnings\(\s*as:\s*\.error\s*\)|"-warnings-as-errors"/.test(settings),
      warningsFix: 'swiftSettings: [.treatAllWarnings(as: .error)]',
    })
  })
}

function missing(
  target: string,
  has: { mode: boolean; modeFix: string; warnings: boolean; warningsFix: string },
): string[] {
  return [
    ...(has.mode ? [] : [`target ${target} is without ${MODE}: ${has.modeFix}`]),
    ...(has.warnings ? [] : [`target ${target} is without ${WARNINGS}: ${has.warningsFix}`]),
  ]
}

type Node = Record<string, unknown>

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const node = (value: unknown): Node => (isNode(value) ? value : {})
const list = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : value === undefined ? [] : [value]

function merge(under: Node, over: Node): Node {
  const merged = { ...under }
  for (const [key, value] of Object.entries(over)) {
    const old = merged[key]
    merged[key] = isNode(old) && isNode(value) ? merge(old, value) : value
  }
  return merged
}

/** A spec with the files it includes underneath. */
function load(path: string, read: (path: string) => string, seen: string[] = []): Node {
  if (seen.includes(path)) return {}
  const own = node(Bun.YAML.parse(read(path)))
  const included = list(own['include']).map((entry) =>
    String(isNode(entry) ? entry['path'] : entry),
  )
  return merge(
    included.reduce<Node>(
      (all, file) => merge(all, load(join(dirname(path), file), read, [...seen, path])),
      {},
    ),
    own,
  )
}

/** One build setting of a settings block in a build configuration. */
function setting(spec: Node, block: unknown, key: string, config: string): unknown {
  const settings = node(block)
  if (!['base', 'configs', 'groups'].some((name) => name in settings)) return settings[key]
  for (const [name, values] of Object.entries(node(settings['configs'])))
    if (config.toLowerCase().includes(name.toLowerCase()) && key in node(values))
      return node(values)[key]
  const base = node(settings['base'])
  if (key in base) return base[key]
  return list(settings['groups'])
    .map((group) => setting(spec, node(spec['settingGroups'])[String(group)], key, config))
    .findLast((value) => value !== undefined)
}

/** A target's settings blocks, the strongest first: its own, those of its templates, the project's. */
function blocks(spec: Node, target: Node): unknown[] {
  const templates = (from: Node): unknown[] =>
    list(from['templates'])
      .toReversed()
      .flatMap((name) => {
        const template = node(node(spec['targetTemplates'])[String(name)])
        return [template['settings'], ...templates(template)]
      })
  return [target['settings'], ...templates(target), spec['settings']]
}

/** OTHER_SWIFT_FLAGS of one level, a string or a list, as its words. */
const words = (value: unknown) => list(value).join(' ').split(/\s+/)
const INHERITED = /^\$(\(inherited\)|\{inherited\}|inherited)$/

/**
 * True where OTHER_SWIFT_FLAGS of a target in one configuration holds -warnings-as-errors. The target's own level,
 * templates included, replaces the project's flags unless it names $(inherited).
 */
function flagged(spec: Node, target: Node, config: string): boolean {
  const read = (block: unknown) => setting(spec, block, 'OTHER_SWIFT_FLAGS', config)
  const own = blocks(spec, target)
    .slice(0, -1)
    .map(read)
    .find((value) => value !== undefined)
  const flags = own === undefined ? [] : words(own)
  if (own === undefined || flags.some((word) => INHERITED.test(word)))
    flags.push(...words(read(spec['settings'])))
  return flags.includes('-warnings-as-errors')
}

/** What each target of an XcodeGen spec lacks; a YAML file without targets is none. */
export function projectFindings(path: string, read: (path: string) => string): string[] {
  const spec = load(path, read)
  const named = Object.keys(node(spec['configs']))
  const configs = named.length > 0 ? named : ['Debug', 'Release']
  return Object.entries(node(spec['targets'])).flatMap(([name, value]) => {
    const target = node(value)
    if ('legacy' in target) return []
    const all = blocks(spec, target)
    const first = (key: string, config: string) =>
      String(all.map((block) => setting(spec, block, key, config)).find((v) => v !== undefined))
    return missing(name, {
      mode: configs.every((config) => Number.parseFloat(first('SWIFT_VERSION', config)) >= 6),
      modeFix: 'SWIFT_VERSION: "6.0"',
      warnings: configs.every(
        (config) =>
          /^(yes|true)$/i.test(first('SWIFT_TREAT_WARNINGS_AS_ERRORS', config)) ||
          flagged(spec, target, config),
      ),
      warningsFix: 'SWIFT_TREAT_WARNINGS_AS_ERRORS: YES',
    })
  })
}
