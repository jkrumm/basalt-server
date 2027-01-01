import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { type Io, main } from '../src/swift/cli.ts'

const root = await mkdtemp(join(tmpdir(), 'basalt-swift-'))
afterAll(() => rm(root, { recursive: true, force: true }))

let out: string[] = []
let err: string[] = []
const spies: { mockRestore(): void }[] = []
beforeEach(() => {
  out = []
  err = []
  spies.push(
    spyOn(console, 'log').mockImplementation((line: string) => void out.push(line)),
    spyOn(console, 'error').mockImplementation((line: string) => void err.push(line)),
  )
})
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

const shipped = (file: string) => readFileSync(join(import.meta.dir, '../swift', file), 'utf8')

const CHILD = 'parent_config: .swiftlint.base.yml\nincluded: [Sources]\n'

const PACKAGE = `// swift-tools-version: 6.2
import PackageDescription

// .target(name: "Commented")
let strict: [SwiftSetting] = [.treatAllWarnings(as: .error)]

let package = Package(
  name: "demo",
  products: [.library(name: "Core", targets: ["Core"])],
  targets: [
    .target(name: "Core", swiftSettings: strict), // every target ) names it
    .target(name: "ObjC"),
    .binaryTarget(name: "Blob", path: "Blob.xcframework"),
    .testTarget(
      name: "CoreTests",
      dependencies: [.target(name: "Core")],
      path: "tests/CoreTests",
      swiftSettings: [.treatAllWarnings(as: .error)]),
  ],
  swiftLanguageModes: [.v6]
)
`

const PROJECT = `name: Demo
settings:
  base:
    SWIFT_VERSION: "6.0"
    SWIFT_TREAT_WARNINGS_AS_ERRORS: YES
targets:
  App:
    type: application
  Widget:
    type: app-extension
    settings:
      PRODUCT_NAME: Widget
`

const REPO: Record<string, string> = {
  '.swiftlint.yml': CHILD,
  'Package.swift': PACKAGE,
  'App/project.yml': PROJECT,
  'Sources/Core/Core.swift': '',
  'Sources/ObjC/guard.m': '',
  'tests/CoreTests/CoreTests.swift': '',
}

function git(cwd: string, ...args: string[]): void {
  const run = Bun.spawnSync(['git', ...args], { cwd, stderr: 'pipe' })
  if (run.exitCode !== 0) throw new Error(run.stderr.toString())
}

async function put(dir: string, files: Record<string, string>): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, file)), { recursive: true })
    await writeFile(join(dir, file), text)
  }
  git(dir, 'add', '-A')
}

async function repo(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(join(root, 'repo-'))
  git(dir, 'init', '-q')
  await put(dir, { ...REPO, ...files })
  return dir
}

async function cli(cwd: string, argv: string[], io: Partial<Io> = {}): Promise<number> {
  out = []
  err = []
  return main(argv, { cwd, env: {}, ...io })
}

/** The findings of a repo that keeps to the standard but for the given files. */
async function findings(files: Record<string, string> = {}): Promise<string[]> {
  const dir = await repo()
  expect(await cli(dir, ['write'])).toBe(0)
  await put(dir, files)
  const code = await cli(dir, ['check'])
  expect(code).toBe(out[0]?.includes('keeps to the standard') ? 0 : 1)
  return code === 0 ? [] : out
}

const json = (dir: string) =>
  JSON.parse(readFileSync(join(dir, '.swift-format'), 'utf8')) as Record<string, unknown>
const customRules = (text: string) =>
  Object.keys((Bun.YAML.parse(text) as { custom_rules: object }).custom_rules)

describe('write', () => {
  test('then check passes, also a second time and after a formatter requoted the base', async () => {
    const dir = await repo()
    expect(await cli(dir, ['write'])).toBe(0)
    expect(await cli(dir, ['check'])).toBe(0)
    const base = join(dir, '.swiftlint.base.yml')
    await writeFile(base, readFileSync(base, 'utf8').replaceAll('  - ', '    - '))
    expect(await cli(dir, ['check'])).toBe(0)
  })

  test('keeps lineLength and indentation and takes the rest from the base', async () => {
    const dir = await repo({
      '.swift-format': '{"version":1,"lineLength":100,"indentation":{"tabs":1},"rules":{"X":true}}',
    })
    expect(await cli(dir, ['write'])).toBe(0)
    const { rules } = JSON.parse(shipped('swift-format.json')) as { rules: object }
    expect(json(dir)).toMatchObject({ lineLength: 100, indentation: { tabs: 1 }, rules })
    expect(json(dir)['rules']).not.toHaveProperty('X')
    expect(await cli(dir, ['check'])).toBe(0)
  })

  test('brings raw_animation only where a manifest names BasaltUI', async () => {
    const dir = await repo()
    const rules = () => customRules(readFileSync(join(dir, '.swiftlint.base.yml'), 'utf8'))
    await cli(dir, ['write'])
    expect(rules()).toEqual(['silent_write', 'unchecked_sendable', 'yield_loop'])
    await put(dir, { 'App/project.yml': `${PROJECT}packages:\n  BasaltUI: { path: ../ui }\n` })
    expect(await cli(dir, ['check'])).toBe(1)
    await cli(dir, ['write'])
    expect(rules()).toEqual(customRules(shipped('swiftlint.base.yml')))
    expect(rules()).toContain('raw_animation')
    expect(await cli(dir, ['check'])).toBe(0)
  })

  test('brings raw_animation where a manifest names only BasaltCore', async () => {
    const dir = await repo({
      'App/project.yml': `${PROJECT}packages:\n  BasaltCore: { path: ../core }\n`,
    })
    expect(await cli(dir, ['write'])).toBe(0)
    const base = readFileSync(join(dir, '.swiftlint.base.yml'), 'utf8')
    expect(customRules(base)).toContain('raw_animation')
    expect(await cli(dir, ['check'])).toBe(0)
  })

  test('leaves a .swift-format it cannot parse alone, and writes nothing', async () => {
    const dir = await repo({ '.swift-format': '{ // mine' })
    expect(await cli(dir, ['write'])).toBe(1)
    expect(existsSync(join(dir, '.swiftlint.base.yml'))).toBe(false)
    expect(readFileSync(join(dir, '.swift-format'), 'utf8')).toBe('{ // mine')
  })
})

describe('check: the config files', () => {
  test('a changed base and a changed .swift-format', async () => {
    const base = shipped('swiftlint.base.yml')
    expect(
      await findings({
        '.swiftlint.base.yml': base.slice(0, base.indexOf('\n  # Keep')).replace('800', '900'),
        '.swift-format': '{"version":1}',
      }),
    ).toEqual([
      '.swiftlint.base.yml: differs from the shared base: run basalt-swift-standard write',
      '.swift-format: differs from the shared base: run basalt-swift-standard write',
    ])
  })

  test('missing files, and one that does not parse', async () => {
    const dir = await repo({ '.swift-format': '{' })
    await rm(join(dir, '.swiftlint.yml'))
    expect(await cli(dir, ['check'])).toBe(1)
    expect(out.map((line) => line.split(': ').slice(0, 2).join(': '))).toEqual([
      '.swiftlint.base.yml: missing',
      '.swift-format: cannot be read',
      '.swiftlint.yml: missing',
    ])
  })

  test.each(['included: [Sources]\n', '', 'parent_config: https://example.com/a.yml\n'])(
    'a .swiftlint.yml without the base as parent: %p',
    async (text) => {
      expect(await findings({ '.swiftlint.yml': text })).toEqual([
        '.swiftlint.yml: the base is not its parent: parent_config: .swiftlint.base.yml',
      ])
    },
  )

  test.each([
    ['disabled_rules:\n  - nesting\n', 'nesting'],
    ['disabled_rules:\n  - nesting # basalt:\n', 'nesting'],
    ['disabled_rules:\n  - type_name # basalt: wire names\n  - nesting\n', 'nesting'],
    ['# basalt: not here\ndisabled_rules: [force_try]\nnesting: 3\n', ''],
    [
      'disabled_rules: [force_try]\nopt_in_rules:\n  - force_try # basalt: elsewhere\n',
      'force_try',
    ],
    ['disabled_rules: [custom_rules]\n', 'custom_rules'],
    ['"disabled_rules": [nesting] # basalt: a key the check does not find\n', 'nesting'],
    ['custom_rules:\n  silent_write:\n    regex: never\n', 'silent_write'],
    ['only_rules: [nesting]\n', 'only_rules'],
    ['child_config: more.yml\n', 'child_config'],
    ['disabled_rules:\n  # basalt: generated tables\n  # are deep\n  - nesting\n', ''],
    ['disabled_rules:\n  - nesting # basalt: generated tables\n  - colon\n', ''],
    [
      'custom_rules:\n  # basalt: our own writer\n  silent_write:\n    regex: x\n  mine:\n    regex: y\n',
      '',
    ],
    ['only_rules: [nesting] # basalt: a spike\n', ''],
  ])('a base rule switched off: %p names %p', async (text, rule) => {
    const found = await findings({ '.swiftlint.yml': CHILD + text })
    expect(found.map((line) => line.split(' ')[1])).toEqual(rule ? [rule] : [])
    for (const line of found) expect(line).toContain('# basalt: <reason>')
  })

  test('a nested .swiftlint.yml needs no parent but a reason', async () => {
    const nested = { 'tests/.swiftlint.yml': 'disabled_rules:\n  - nesting\n' }
    expect(await findings(nested)).toEqual([
      expect.stringMatching(/^tests\/\.swiftlint\.yml: nesting is switched off/),
    ])
  })
})

describe('check: Package.swift', () => {
  const lacks = async (from: string, to: string) => {
    const text = PACKAGE.replace(from, to)
    expect(text).not.toBe(PACKAGE)
    return (await findings({ 'Package.swift': text })).map((line) =>
      line.replace('Package.swift: ', '').replace(/(mode|errors): .*/, '$1'),
    )
  }
  const both = (what: string) => [`target Core is ${what}`, `target CoreTests is ${what}`]

  test('each target without warnings as errors is named', async () => {
    expect(await lacks(', swiftSettings: strict', '')).toEqual([
      'target Core is without warnings as errors',
    ])
    expect(await lacks('= [.treatAllWarnings(as: .error)]', '= []')).toEqual([
      'target Core is without warnings as errors',
    ])
    expect(
      await lacks('(as: .error)]),', '(as: .error, .when(configuration: .release))]),'),
    ).toEqual(['target CoreTests is without warnings as errors'])
  })

  test('Swift 6 mode comes from the package, its tools version or the target', async () => {
    expect(await lacks('[.v6]', '[.v5]')).toEqual(both('without Swift 6 mode'))
    expect(await lacks(',\n  swiftLanguageModes: [.v6]', '')).toEqual([])
    const old = PACKAGE.replace(',\n  swiftLanguageModes: [.v6]', '').replace('6.2', '5.10')
    expect(await findings({ 'Package.swift': old })).toHaveLength(2)
    expect(
      await lacks('swiftSettings: strict', 'swiftSettings: strict + [.swiftLanguageMode(.v5)]'),
    ).toEqual(['target Core is without Swift 6 mode'])
  })

  test('targets as a constant are read, a computed list is a finding', async () => {
    const [head = '', tail = ''] = PACKAGE.split('  targets: [\n    .target(name: "Core"')
    const constant = `let all: [Target] = [.target(name: "Core")]\n${head}  targets: all)\n`
    expect(await findings({ 'Package.swift': constant })).toHaveLength(1)
    const unread = [
      `${head}  targets: names.map { .target(name: $0) })\n`,
      `${head}  targets: [.target(name: "Core"${tail.replace('],\n  swiftL', '] + more,\n  swiftL')}`,
      `${head}  targets: names)\n`,
      `${head})\npackage.targets += [.target(name: "Core")]\n`,
    ]
    for (const text of unread)
      expect(await findings({ 'Package.swift': text })).toEqual([
        expect.stringContaining('cannot be read'),
      ])
    expect(await findings({ 'Package.swift': `${head})\n` })).toEqual([])
    expect(await findings({ 'Package.swift': 'let x = 1\n' })).toHaveLength(1)
    expect(await lacks('.target(name: "ObjC")', 'helper("ObjC")')).toEqual([
      'a target cannot be read: helper("ObjC")',
    ])
  })
})

describe('check: project.yml', () => {
  const project = async (text: string, more: Record<string, string> = {}) =>
    (await findings({ 'App/project.yml': text, ...more })).map((line) =>
      line.replace('App/project.yml: ', '').replace(/(mode|errors): .*/, '$1'),
    )
  const flag = '    SWIFT_TREAT_WARNINGS_AS_ERRORS: YES\n'

  test('a missing flag is one finding per target', async () => {
    expect(await project(PROJECT.replace(flag, ''))).toEqual([
      'target App is without warnings as errors',
      'target Widget is without warnings as errors',
    ])
    expect(await project(PROJECT.replace('"6.0"', '5.10'))).toEqual([
      'target App is without Swift 6 mode',
      'target Widget is without Swift 6 mode',
    ])
  })

  test('a target or one configuration that takes it back is found', async () => {
    expect(await project(`${PROJECT}      SWIFT_VERSION: "5.0"\n`)).toEqual([
      'target Widget is without Swift 6 mode',
    ])
    const release = `  configs:\n    release:\n      SWIFT_TREAT_WARNINGS_AS_ERRORS: NO\n`
    expect(await project(PROJECT.replace('targets:\n', `${release}targets:\n`))).toHaveLength(2)
    expect(
      await project(
        PROJECT.replace('targets:\n', `${release}configs: { Debug: debug }\ntargets:\n`),
      ),
    ).toEqual([])
  })

  test('the compiler flag in OTHER_SWIFT_FLAGS counts, as a string or a list', async () => {
    const bare = PROJECT.replace(flag, '')
    const inBase = (flags: string) =>
      bare.replace('  base:\n', `  base:\n    OTHER_SWIFT_FLAGS: ${flags}\n`)
    const string = '$(inherited) -warnings-as-errors -Wwarning DeprecatedDeclaration'
    expect(await project(inBase(string))).toEqual([])
    expect(await project(inBase('[$(inherited), -warnings-as-errors]'))).toEqual([])
    expect(await project(inBase('-no-warnings-as-errors'))).toHaveLength(2)
    const own = (flags: string) => `${inBase(string)}      OTHER_SWIFT_FLAGS: ${flags}\n`
    expect(await project(own('$(inherited) -DX'))).toEqual([])
    expect(await project(own('-DX'))).toEqual(['target Widget is without warnings as errors'])
  })

  test('templates, setting groups and included files count', async () => {
    const bare = PROJECT.replace(flag, '')
    const groups = `settingGroups:\n  strict:\n    SWIFT_TREAT_WARNINGS_AS_ERRORS: true\n`
    expect(
      await project(bare.replace('  base:\n', '  groups: [strict]\n  base:\n') + groups),
    ).toEqual([])
    const template = `targetTemplates:\n  Strict:\n    settings:\n  ${flag}`
    expect(await project(`${bare}    templates: [Strict]\n${template}`)).toEqual([
      'target App is without warnings as errors',
    ])
    const include = `include: [base.yml, { path: more.yml }]\n${bare}`
    const base = `include: project.yml\nsettings:\n  base:\n${flag}`
    const more = 'targets:\n  Old: { legacy: {} }\n'
    expect(await project(include, { 'App/base.yml': base, 'App/more.yml': more })).toEqual([])
    expect(await project(include)).toEqual([expect.stringContaining('cannot be read')])
  })

  test('a YAML file that is no XcodeGen spec is none', async () => {
    expect(await project('- a\n- b\n')).toEqual([])
  })
})

/** Each own rule with lines it finds and lines it leaves. A sample stands alone in its file. */
const SAMPLES: Record<string, { bad: string[]; good: string[] }> = {
  silent_write: {
    bad: [
      'try? data.write(to: url)',
      'try? Data("a (b)".utf8).write(to: url)',
      'let data = try? JSONEncoder().encode(value)',
      'try? await store.save(config)',
      'try? self.savePresets()',
      'try? files[0]?.moveItem(at: a, to: b)',
      'try? FileManager.default\n  .copyItem(at: a, to: b)',
      'try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)',
    ],
    good: [
      'try data.write(to: url)',
      'do { try data.write(to: url) } catch { log(error) }',
      'try? FileManager.default.removeItem(at: url)',
      'let items = try? store.savedItems()',
      'let old = try? parse(saved)\nstore.write(old)',
      'try? encoder.reset()',
      '// try? data.write(to: url)',
    ],
  },
  raw_animation: {
    bad: [
      'withAnimation(.smooth) { on = true }',
      'withAnimation { on = true }',
      'view.animation(.smooth, value: on)',
    ],
    good: [
      'view.basaltAnimation(.smooth, value: on)',
      'withBasaltAnimation { on = true }',
      'TimelineView(.animation(minimumInterval: 1)) { _ in }',
      '// withAnimation(.smooth)',
    ],
  },
  yield_loop: {
    bad: [
      'while !done { await Task.yield() }',
      'Task { while !done { await Task.yield() } }',
      'while !done {\n  count += 1\n  await Task.yield()\n}',
      'repeat { await Task.yield() } while !done',
    ],
    good: [
      'for _ in 0..<100 { await Task.yield() }',
      'while !done { try await clock.sleep(for: .milliseconds(5)) }',
      '// Waits a while.\nfunc settle() async { await Task.yield() }',
      'while busy { step() }\nawait Task.yield()',
    ],
  },
  unchecked_sendable: {
    bad: [
      'final class Box: @unchecked Sendable {}',
      'let limit = 1\nfinal class Box: @unchecked Sendable {}',
      '// The lock guards it.\n\nfinal class Box: @unchecked Sendable {}',
      '// MARK: - Box\nfinal class Box: @unchecked Sendable {}',
      'final class Box:\n  Base, @unchecked Sendable\n{\n}',
      'extension Box: @unchecked Sendable {}',
    ],
    good: [
      '// The lock guards count.\nfinal class Box: @unchecked Sendable {}',
      '/// A box. The lock guards count.\n@MainActor\nfinal class Box: @unchecked Sendable {}',
      '/* The lock guards count. */\nfinal class Box:\n  Base, @unchecked Sendable\n{\n}',
      'final class Box: @unchecked Sendable {} // the lock guards count',
      'final class Box: Sendable {}',
    ],
  },
}

const cases = Object.entries(SAMPLES).flatMap(([rule, { bad, good }]) => [
  ...bad.map((sample) => [rule, 'finds', sample] as const),
  ...good.map((sample) => [rule, 'leaves', sample] as const),
])

describe('the own rules', () => {
  const { custom_rules: rules } = Bun.YAML.parse(shipped('swiftlint.base.yml')) as {
    custom_rules: Record<
      string,
      { regex: string; message: string; excluded_match_kinds?: string[] }
    >
  }

  test('each has samples and says the way out', () => {
    expect(Object.keys(rules).toSorted()).toEqual(Object.keys(SAMPLES).toSorted())
    for (const { message } of Object.values(rules)) expect(message).toMatch(/use|await|comment/i)
  })

  // The patterns stay in what ICU and JavaScript read alike; SwiftLint drops matches in comments itself.
  test.each(cases)('%s %s %p', (rule, verdict, sample) => {
    const own = rules[rule]
    if (!own) throw new Error(`no rule ${rule}`)
    const text = own.excluded_match_kinds ? sample.replace(/\/\/.*/g, '') : sample
    expect(new RegExp(own.regex, 'gms').test(text)).toBe(verdict === 'finds')
  })

  const { swiftlint } = JSON.parse(shipped('tools.json')) as {
    swiftlint: { version: string; bin: string }
  }
  const cache = process.env['XDG_CACHE_HOME'] || join(homedir(), '.cache')
  const binary = join(cache, `basalt-config/swiftlint-${swiftlint.version}/${swiftlint.bin}`)

  // Runs where "basalt-swift-standard tool swiftlint" has been called before: a test downloads nothing.
  test.skipIf(!existsSync(binary))('the pinned SwiftLint agrees on every sample', async () => {
    const dir = await mkdtemp(join(root, 'lint-'))
    await writeFile(join(dir, 'base.yml'), shipped('swiftlint.base.yml'))
    for (const [index, [, , sample]] of cases.entries())
      await writeFile(join(dir, `case${index}.swift`), `${sample}\n`)
    const run = Bun.spawnSync(
      [binary, 'lint', '--quiet', '--no-cache', '--reporter', 'json', '--config', 'base.yml', '.'],
      { cwd: dir, stderr: 'pipe' },
    )
    const hits = JSON.parse(run.stdout.toString()) as { file: string; rule_id: string }[]
    for (const [index, [rule, verdict, sample]] of cases.entries())
      expect(
        hits.some((hit) => hit.rule_id === rule && hit.file.endsWith(`/case${index}.swift`)),
        `${rule} ${verdict} ${sample}`,
      ).toBe(verdict === 'finds')
  })
})

// A "rules" key replaces swift-format's whole rule map: a rule it does not name is off.
describe('the shared .swift-format', () => {
  const ADDED = [
    'NeverForceUnwrap',
    'NeverUseForceTry',
    'NeverUseImplicitlyUnwrappedOptionals',
  ] as const
  const { rules } = JSON.parse(shipped('swift-format.json')) as { rules: Record<string, boolean> }

  // Needs no toolchain: the gate may have none. swift-format 6.4 has 43 rules and leaves these off by default.
  test('names the whole rule map, off only where swift-format is', () => {
    expect(Object.keys(rules)).toHaveLength(43)
    expect(Object.keys(rules).filter((rule) => !rules[rule])).toEqual([
      'AllPublicDeclarationsHaveDocumentation',
      'AlwaysUseLiteralForEmptyCollectionInit',
      'BeginDocumentationCommentWithOneLineSummary',
      'NoEmptyLinesOpeningClosingBraces',
      'NoLeadingUnderscores',
      'OmitExplicitReturns',
      'UseEarlyExits',
      'UseWhereClausesInForLoops',
      'ValidateDocumentationComments',
    ])
  })

  // Runs where a Swift toolchain brings swift-format.
  test.skipIf(!Bun.which('swift'))('keeps every default rule and adds three', async () => {
    const dir = await mkdtemp(join(root, 'format-'))
    const swift = (...args: string[]) =>
      Bun.spawnSync(['swift', 'format', ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
    const defaults = JSON.parse(swift('dump-configuration').stdout.toString()) as {
      rules: Record<string, boolean>
    }
    const off = Object.keys(defaults.rules).filter((rule) => defaults.rules[rule] && !rules[rule])
    expect(off).toEqual([])
    for (const rule of ADDED) expect(rules[rule]).toBe(true)

    await writeFile(join(dir, '.swift-format'), shipped('swift-format.json'))
    await writeFile(join(dir, 'planted.swift'), 'let planted = 1;\nlet Bad_Name = 2\n')
    const lint = swift('lint', '--strict', 'planted.swift')
    expect(lint.exitCode).not.toBe(0)
    for (const rule of ['DoNotUseSemicolons', 'AlwaysUseLowerCamelCase'])
      expect(lint.stderr.toString()).toContain(rule)
  })
})

describe('tool', () => {
  // A zip with app/bin/tool, a two-line shell script without the executable bit.
  const ZIP =
    'UEsDBAoAAAAAALI6nl0AAAAAAAAAAAAAAAAEAAAAYXBwL1BLAwQKAAAAAACyOp5dAAAAAAAAAAAAAAAACAAAAGFwcC9iaW4vUEsDBAoAAAAAALI6nl0vOtrpEgAAABIAAAAMAAAAYXBwL2Jpbi90b29sIyEvYmluL3NoCmVjaG8gaGkKUEsBAh4DCgAAAAAAsjqeXQAAAAAAAAAAAAAAAAQAAAAAAAAAAAAQAO1BAAAAAGFwcC9QSwECHgMKAAAAAACyOp5dAAAAAAAAAAAAAAAACAAAAAAAAAAAABAA7UEiAAAAYXBwL2Jpbi9QSwECHgMKAAAAAACyOp5dLzra6RIAAAASAAAADAAAAAAAAAABAAAApIFIAAAAYXBwL2Jpbi90b29sUEsFBgAAAAADAAMAogAAAIQAAAAAAA=='

  const fixture = async (bytes: Uint8Array | string, sha256?: string) => {
    const dir = await mkdtemp(join(root, 'tool-'))
    await writeFile(join(dir, 'tool.zip'), bytes)
    const pin = {
      version: '1.0.0',
      url: `file://${dir}/tool.zip`,
      sha256: sha256 ?? new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
      bin: 'app/bin/tool',
    }
    const io = {
      env: { XDG_CACHE_HOME: join(dir, 'cache') },
      pins: { swiftlint: pin },
      platform: 'darwin-arm64',
    }
    const cached = () => {
      const place = join(dir, 'cache/basalt-config')
      return existsSync(place) ? readdirSync(place) : []
    }
    return { dir, io, cached }
  }

  test('prints the path of a runnable binary and downloads it once', async () => {
    const { dir, io, cached } = await fixture(Buffer.from(ZIP, 'base64'))
    expect(await cli(dir, ['tool', 'swiftlint'], io)).toBe(0)
    const [path = ''] = out
    expect(Bun.spawnSync([path]).stdout.toString()).toBe('hi\n')
    expect(cached()).toEqual(['swiftlint-1.0.0'])
    await rm(join(dir, 'tool.zip'))
    expect(await cli(dir, ['tool', 'swiftlint'], io)).toBe(0)
    expect([out, err]).toEqual([[path], []])
  })

  test('two runs at once share one copy', async () => {
    const { dir, io, cached } = await fixture(Buffer.from(ZIP, 'base64'))
    const codes = await Promise.all(
      [1, 2].map(() => main(['tool', 'swiftlint'], { cwd: dir, ...io })),
    )
    expect(codes).toEqual([0, 0])
    expect(cached()).toEqual(['swiftlint-1.0.0'])
  })

  test('a wrong checksum or a broken archive installs nothing', async () => {
    const wrong = await fixture(Buffer.from(ZIP, 'base64'), '0'.repeat(64))
    expect(await cli(wrong.dir, ['tool', 'swiftlint'], wrong.io)).toBe(1)
    expect(err.join()).toContain('wrong checksum')
    expect([out, wrong.cached()]).toEqual([[], []])
    const broken = await fixture('no zip')
    expect(await cli(broken.dir, ['tool', 'swiftlint'], broken.io)).toBe(1)
    expect(broken.cached()).toEqual([])
  })

  test('refuses a platform it has no pin for', async () => {
    const { dir, io } = await fixture('')
    expect(await cli(dir, ['tool', 'swiftlint'], { ...io, platform: 'linux-x64' })).toBe(1)
    expect(err.join()).toContain('darwin-arm64 only')
  })

  test('the pins name an exact version in the address and a sha256', () => {
    const pins = JSON.parse(shipped('tools.json')) as Record<string, Record<string, string>>
    expect(Object.keys(pins)).toEqual(['swiftlint', 'xcodegen', 'periphery'])
    for (const { version = '', url, sha256 } of Object.values(pins)) {
      expect(url).toContain(`/${version}/`)
      expect(sha256).toMatch(/^[0-9a-f]{64}$/)
    }
  })
})

describe('usage', () => {
  test.each([
    [[]],
    [['wrote']],
    [['check', '.']],
    [['tool']],
    [['tool', 'xcode']],
    [['tool', 'toString']],
  ])('%p exits 2', async (argv: string[]) => {
    expect(await cli(root, argv)).toBe(2)
    expect(err.join()).toStartWith('usage: ')
  })

  test('--help exits 0, a folder outside git exits 1 with the cause', async () => {
    expect(await cli(root, ['--help'])).toBe(0)
    expect(await cli(root, ['check'])).toBe(1)
    expect(err.join()).toContain('not a git repository')
  })
})
