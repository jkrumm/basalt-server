import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { main } from '../src/rust/cli.ts'

const root = await mkdtemp(join(tmpdir(), 'basalt-rust-'))
afterAll(() => rm(root, { recursive: true, force: true }))

let out: string[] = []
const spies: { mockRestore(): void }[] = []
beforeEach(() => {
  out = []
  spies.push(
    spyOn(console, 'log').mockImplementation((line: string) => void out.push(line)),
    spyOn(console, 'error').mockImplementation((line: string) => void out.push(line)),
  )
})
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

const LIB = '#![forbid(unsafe_code)]\n'
const WORKSPACE = {
  'Cargo.toml': '[workspace]\nmembers = ["crates/core"]\n',
  'crates/core/Cargo.toml': '[package]\nname = "core"\nversion = "0.1.0"\n',
  'crates/core/src/lib.rs': LIB,
}

async function repo(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(join(root, 'repo-'))
  for (const [file, text] of Object.entries({ ...WORKSPACE, ...files })) {
    await mkdir(dirname(join(dir, file)), { recursive: true })
    await writeFile(join(dir, file), text)
  }
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
  return dir
}

const read = (dir: string, file: string) => readFile(join(dir, file), 'utf8')

const WRITTEN = [
  'Cargo.toml',
  'crates/core/Cargo.toml',
  'clippy.toml',
  'deny.toml',
  'rust-toolchain.toml',
  '.cargo/config.toml',
]
const all = (dir: string) => Promise.all(WRITTEN.map((file) => read(dir, file)))

async function replace(dir: string, file: string, from: string, to: string): Promise<void> {
  const text = await read(dir, file)
  expect(text).toContain(from)
  await writeFile(
    join(dir, file),
    text.replace(from, () => to),
  )
}

function check(dir: string): { code: number; text: string } {
  out = []
  return { code: main(['check'], dir), text: out.join('\n') }
}

async function written(files: Record<string, string> = {}): Promise<string> {
  const dir = await repo(files)
  expect(main(['write'], dir), out.join('\n')).toBe(0)
  return dir
}

describe('write', () => {
  test('brings a bare workspace to a green check, and a second run changes nothing', async () => {
    const dir = await written()
    expect(check(dir).code).toBe(0)
    const first = await all(dir)
    expect(main(['write'], dir)).toBe(0)
    expect(await all(dir)).toEqual(first)
  })

  test("keeps a repo's own values, bans, licences and git sources", async () => {
    const dir = await written({
      'Cargo.toml': [
        '[workspace]',
        'members = ["crates/core"]',
        '',
        '[workspace.lints.rust]',
        'unsafe_code = "forbid" # stricter',
        'trivial_casts = "warn"',
        '',
        '[workspace.lints]',
        'clippy.unwrap_used = "forbid"',
        '',
      ].join('\n'),
      'clippy.toml':
        'disallowed-methods = [\n  { path = "std::process::abort", reason = "own" } # ours\n]\n',
      'deny.toml': [
        '[graph]',
        'targets = ["aarch64-apple-ios"]',
        '',
        '[licenses]',
        'allow = ["MIT", "OFL-1.1"]',
        '',
        '[sources]',
        'allow-git = ["https://github.com/example/fork"]',
        '',
      ].join('\n'),
      'rust-toolchain.toml': '[toolchain]\nchannel = "1.102.0"\ncomponents = ["rust-src"]\n',
    })
    expect(check(dir)).toEqual({ code: 0, text: 'basalt-rust: this repo keeps to the base' })
    const clippy = Bun.TOML.parse(await read(dir, 'clippy.toml')) as {
      'disallowed-methods': { path: string }[]
    }
    expect(clippy['disallowed-methods'].map((ban) => ban.path)).toEqual([
      'std::process::abort',
      'std::env::set_var',
      'std::env::remove_var',
    ])
    const deny = Bun.TOML.parse(await read(dir, 'deny.toml'))
    expect(deny).toMatchObject({
      graph: {
        targets: ['aarch64-apple-ios', 'aarch64-apple-darwin', 'x86_64-unknown-linux-gnu'],
      },
      licenses: { allow: ['MIT', 'OFL-1.1'] },
      sources: { 'allow-git': ['https://github.com/example/fork'], 'unknown-git': 'deny' },
    })
    expect(await read(dir, 'Cargo.toml')).toContain('unsafe_code = "forbid" # stricter')
  })

  test('keeps the last item whole where the closing bracket shares its line', async () => {
    const dir = await written()
    await writeFile(
      join(dir, 'rust-toolchain.toml'),
      '[toolchain]\nchannel = "1.101.0"\nprofile = "minimal"\ncomponents = [\n  "rust-analyzer"]\n',
    )
    expect(main(['write'], dir)).toBe(0)
    expect(Bun.TOML.parse(await read(dir, 'rust-toolchain.toml'))).toMatchObject({
      toolchain: { components: ['rust-analyzer', 'rustfmt', 'clippy'] },
    })
  })

  test('names a table it cannot add to without editing a line', async () => {
    const dir = await repo({ 'clippy.toml': '', 'deny.toml': 'bans = { wildcards = "deny" }\n' })
    expect(main(['write'], dir)).toBe(1)
    expect(out).toContain('deny.toml: bans.multiple-versions is missing, add it by hand')
  })

  test('never changes a weaker value', async () => {
    const dir = await written()
    await replace(dir, 'clippy.toml', 'threshold = 100', 'threshold = 300')
    expect(main(['write'], dir)).toBe(0)
    expect(await read(dir, 'clippy.toml')).toContain('threshold = 300')
  })
})

describe('check', () => {
  test.each([
    ['Cargo.toml', 'todo = "deny"\n', '', 'workspace.lints.clippy.todo is missing'],
    [
      'clippy.toml',
      '  { path = "std::env::set_var", reason = "races other threads" },\n',
      '',
      'lacks std::env::set_var',
    ],
    ['deny.toml', 'unknown-git = "deny"\n', '', 'sources.unknown-git is missing'],
    ['crates/core/Cargo.toml', 'workspace = true', '', 'lints.workspace is missing'],
  ])('a missing key in %s exits 1', async (file, from, to, finding) => {
    const dir = await written()
    await replace(dir, file, from, to)
    const result = check(dir)
    expect(result.code).toBe(1)
    expect(result.text).toContain(finding)
  })

  test.each([
    ['Cargo.toml', 'unwrap_used = "deny"', 'unwrap_used = "warn"'],
    ['Cargo.toml', 'priority = -1', 'priority = 0'],
    ['clippy.toml', 'threshold = 100', 'threshold = 101'],
    ['deny.toml', 'wildcards = "deny"', 'wildcards = "warn"'],
    ['rust-toolchain.toml', '"1.101.0"', '"1.99.0"'],
    ['rust-toolchain.toml', '"1.101.0"', '"stable"'],
    ['.cargo/config.toml', '"7 days"', '"3 days"'],
  ])('a weaker value in %s exits 1 until its line says why', async (file, from, to) => {
    const dir = await written()
    await replace(dir, file, from, to)
    expect(check(dir).code).toBe(1)
    expect(check(dir).text).toContain('weaker than')
    const lines = (await read(dir, file)).split('\n')
    const at = lines.findIndex((line) => line.includes(to))
    lines[at] += ' # basalt: an old dependency'
    await writeFile(join(dir, file), lines.join('\n'))
    expect(check(dir).code).toBe(0)
  })

  test("a crate's own lints table takes none of the base until its header says why", async () => {
    const manifest = 'crates/core/Cargo.toml'
    const dir = await written()
    await replace(dir, manifest, 'workspace = true', 'rust.unsafe_code = "deny"')
    expect(check(dir).text).toContain('lints.workspace is missing')
    await replace(dir, manifest, '[lints]', '[lints] # basalt: generated bindings')
    expect(check(dir).code).toBe(0)
  })

  test('a weaker value in an inline table takes its reason from that line', async () => {
    const dir = await written()
    const deny = await read(dir, 'deny.toml')
    const bans = 'multiple-versions = "warn", wildcards = "warn", allow-wildcard-paths = true'
    const inline = `bans = { ${bans} }\n${deny.replace(/\[bans\][^[]*/, '')}`
    await writeFile(join(dir, 'deny.toml'), inline)
    expect(check(dir).text).toContain('bans.wildcards is "warn", weaker than')
    await writeFile(join(dir, 'deny.toml'), inline.replace(' }\n', ' } # basalt: a path crate\n'))
    expect(check(dir).code).toBe(0)
  })

  test('a missing file exits 1', async () => {
    const result = check(await repo())
    expect(result.code).toBe(1)
    expect(result.text).toContain('deny.toml: missing: run basalt-rust write')
  })

  test.each([
    ['crates/core/src/lib.rs', '// #![forbid(unsafe_code)]\n'],
    ['crates/core/src/bin/tool.rs', 'fn main() {}\n'],
    ['crates/core/tests/api.rs', ''],
    ['crates/core/build.rs', 'fn main() {}\n'],
  ])('a missing forbid in %s exits 1, unless the crate is named', async (file, text) => {
    const dir = await written({ [file]: text })
    const result = check(dir)
    expect(result.code).toBe(1)
    expect(result.text).toContain(`${file}: no #![forbid(unsafe_code)]`)
    const manifest = await read(dir, 'Cargo.toml')
    await writeFile(
      join(dir, 'Cargo.toml'),
      `${manifest}\n[workspace.metadata.basalt]\nunsafe-crates = ["core"]\n`,
    )
    expect(check(dir).code).toBe(0)
  })

  test('a target with its own path is a crate root too', async () => {
    const manifest = '[package]\nname = "core"\nversion = "0.1.0"\n[[bin]]\npath = "cli/main.rs"\n'
    const dir = await written({ 'crates/core/Cargo.toml': manifest, 'crates/core/cli/main.rs': '' })
    expect(check(dir).text).toContain('crates/core/cli/main.rs: no #![forbid(unsafe_code)]')
  })

  test('a manifest the workspace excludes is no crate of it', async () => {
    const dir = await written({
      'Cargo.toml': '[workspace]\nmembers = ["crates/core"]\nexclude = ["vendor"]\n',
      'vendor/dep/Cargo.toml': '[package]\nname = "dep"\nversion = "0.1.0"\n',
      'vendor/dep/src/lib.rs': '',
    })
    expect(check(dir).code).toBe(0)
  })

  test('a base file that does not parse is a finding, and --help exits 0', async () => {
    const dir = await written()
    await writeFile(join(dir, 'deny.toml'), '[bans\n')
    expect(check(dir).text).toContain('deny.toml: cannot be read')
    expect(main(['--help'], dir)).toBe(0)
  })

  test('a directory without a Cargo.toml exits 1, a wrong call 2', async () => {
    expect(main(['check'], root)).toBe(1)
    expect(main(['fix'], root)).toBe(2)
  })
})
