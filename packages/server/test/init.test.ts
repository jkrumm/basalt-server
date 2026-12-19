import { afterAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseJsonc } from '../src/doctor/config.ts'
import { FLAGS } from '../src/doctor/flags.ts'
import { dispatch, USAGE } from '../src/dispatch.ts'
import { fill, FIXED_PINS, init, templatePins } from '../src/init/index.ts'

const ROOT = join(import.meta.dir, '../../..')
const EXACT = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/

const scratch = await mkdtemp(join(tmpdir(), 'basalt-init-test-'))
afterAll(() => rm(scratch, { recursive: true, force: true }))

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : {}

async function files(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .toSorted()
}

test('writes every template file with the name filled in and nothing left to fill', async () => {
  const dir = join(scratch, 'one')
  const result = await init([dir, '--name', 'my-server'])
  expect(result).toEqual({
    code: 0,
    stdout: [
      `my-server: 22 files in ${dir}`,
      `next: cd ${dir} && bun install --minimum-release-age-excludes=@types/bun,bun-types && make check`,
    ],
    stderr: [],
  })
  const written = await files(dir)
  expect(written).toContain('src/main.ts')
  expect(written).toContain('.oxlintrc.json')
  expect(written).toContain('.gitignore')
  expect(written.filter((path) => path.endsWith('.tpl'))).toEqual([])
  for (const path of written) {
    const text = await Bun.file(join(dir, path)).text()
    expect({ path, left: text.includes('{{') }).toEqual({ path, left: false })
  }
  expect(await Bun.file(join(dir, 'src/telemetry.ts')).text()).toContain("serviceName: 'my-server'")
})

test('a generated server keeps error messages out of its exported log records', async () => {
  const dir = join(scratch, 'messages')
  await init([dir])
  expect(await Bun.file(join(dir, 'src/telemetry.ts')).text()).toContain(
    'logRecordProcessors: [dropLogErrorMessages]',
  )
  // The processor scrubs `exception.*` alone, so the report's body must not carry the message.
  expect(await Bun.file(join(dir, 'src/main.ts')).text()).toContain(
    "report: (error) => log.error('failed', { error }),",
  )
})

test('every pin of the generated package.json is exact', async () => {
  const dir = join(scratch, 'pins')
  await init([dir])
  const manifest = record(await Bun.file(join(dir, 'package.json')).json())
  expect(manifest['name']).toBe('pins')
  const pinned = { ...record(manifest['dependencies']), ...record(manifest['devDependencies']) }
  expect(Object.keys(pinned).length).toBeGreaterThan(15)
  for (const [name, version] of Object.entries(pinned)) {
    expect({ name, exact: EXACT.test(String(version)) }).toEqual({ name, exact: true })
  }
})

test('the template takes the pins the repo holds', async () => {
  const pins = await templatePins()
  const root = record(await Bun.file(join(ROOT, 'package.json')).json())
  const reference = record(await Bun.file(join(ROOT, 'apps/reference/package.json')).json())
  const versions = record(await Bun.file(join(ROOT, 'packages/server/versions.json')).json())
  const base = record(await Bun.file(join(ROOT, 'packages/basalt-config/package.json')).json())
  const bun = String(record(base['toolPins'])['bun'])
  expect(pins['bun']).toBe(bun)
  expect(pins['@types/bun']).toBe(bun)
  expect(root['packageManager']).toBe(`bun@${bun}`)
  expect(record(root['devDependencies'])['@types/bun']).toBe(bun)
  expect(record(reference['dependencies'])['zod']).toBe(FIXED_PINS.zod)
  for (const [name, version] of Object.entries(versions)) expect(pins[name]).toBe(String(version))
  const tools = record(await Bun.file(join(ROOT, 'packages/server/effect-tools.json')).json())
  expect(record(Array.isArray(tools['sets']) ? tools['sets'][0] : undefined)).toMatchObject({
    oxlint: pins['oxlint'],
    'oxlint-tsgolint': pins['oxlint-tsgolint'],
    '@effect/tsgo': pins['@effect/tsgo'],
  })
})

test('refuses a directory that holds anything, and leaves it as it was', async () => {
  const dir = join(scratch, 'taken')
  await mkdir(dir)
  await Bun.write(join(dir, 'keep.txt'), 'mine')
  const result = await init([dir, '--name', 'taken'])
  expect(result.code).toBe(2)
  expect(result.stderr).toEqual([
    `basalt-server init: ${dir} is not empty: init writes into a new or empty directory`,
  ])
  expect(await files(dir)).toEqual(['keep.txt'])
  const file = join(scratch, 'a-file')
  await Bun.write(file, 'x')
  expect((await init([file])).code).toBe(2)
})

test('takes an empty directory and names the server after it', async () => {
  const dir = join(scratch, 'empty-one')
  await mkdir(dir)
  expect((await init([dir])).code).toBe(0)
  expect(await Bun.file(join(dir, 'package.json')).text()).toContain('"name": "empty-one"')
})

test.each([
  ['no directory', [], 'usage: basalt-server init <dir> [--name <name>]'],
  ['two directories', ['a', 'b'], 'usage: basalt-server init <dir> [--name <name>]'],
  [
    'an unknown option',
    ['a', '--force'],
    '--force is not an option. usage: basalt-server init <dir> [--name <name>]',
  ],
  [
    'a name option with no name',
    ['a', '--name'],
    '--name needs a value. usage: basalt-server init <dir> [--name <name>]',
  ],
  [
    'a name that is no package name',
    ['a', '--name', 'My Server'],
    'the name "My Server" must be lowercase letters, digits and hyphens, starting with a letter',
  ],
])('misuse: %s', async (_case, argv, line) => {
  expect(await init(argv)).toEqual({ code: 2, stdout: [], stderr: [`basalt-server init: ${line}`] })
})

test('--help is no misuse: the bin prints its usage and exits 0', async () => {
  const both = ['init <dir> [--name <name>]', 'doctor [dir] [--entry <file>]']
  for (const argv of [['--help'], ['-h']]) {
    const { code, stdout, stderr } = await dispatch(argv)
    expect({ code, stderr }).toEqual({ code: 0, stderr: [] })
    for (const verb of both) expect(stdout.join('\n')).toContain(verb)
  }
  expect(await dispatch(['init', '--help'])).toEqual({
    code: 0,
    stdout: ['usage: basalt-server init <dir> [--name <name>]'],
    stderr: [],
  })
  expect(await dispatch(['init', 'a', '-h'])).toMatchObject({ code: 0, stderr: [] })
  expect(await dispatch(['doctor', '--help'])).toEqual({
    code: 0,
    stdout: ['usage: basalt-server doctor [dir] [--entry <file>]'],
    stderr: [],
  })
})

test('a bare call and an unknown command print the usage to stderr and exit 2', async () => {
  const bare = await dispatch([])
  expect(bare).toEqual({ code: 2, stdout: [], stderr: USAGE })
  expect(USAGE.join('\n')).toContain('init <dir>')
  expect(USAGE.join('\n')).toContain('doctor [dir]')
  const unknown = await dispatch(['nothing'])
  expect(unknown).toMatchObject({ code: 2, stdout: [] })
  expect(unknown.stderr).toEqual(['basalt-server: unknown command nothing', ...USAGE])
})

test('the bin: --help exits 0 on stdout, a bare call exits 2 on stderr', async () => {
  const cli = join(ROOT, 'packages/server/src/cli.ts')
  const spawn = async (...args: string[]) => {
    const child = Bun.spawn(['bun', cli, ...args], { stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { code, stdout, stderr }
  }
  expect(await spawn('--help')).toEqual({ code: 0, stdout: USAGE.join('\n') + '\n', stderr: '' })
  expect(await spawn('init', '--help')).toMatchObject({ code: 0, stderr: '' })
  expect(await spawn()).toEqual({ code: 2, stdout: '', stderr: USAGE.join('\n') + '\n' })
})

test('a placeholder with no value is an error, not an empty string', () => {
  expect(fill('{{name}} {{pin:effect}}', 'x', { effect: '1.2.3' })).toBe('x 1.2.3')
  expect(() => fill('{{pin:nothing}}', 'x', {})).toThrow('not known: pin:nothing')
})

test('the bin runs init and doctor', async () => {
  const dir = join(scratch, 'bin')
  const child = Bun.spawn(['bun', join(ROOT, 'packages/server/src/cli.ts'), 'init', dir], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(await child.exited).toBe(0)
  expect(await new Response(child.stdout).text()).toStartWith('bin: 22 files in ')

  // Doctor resolves the strict presets through node_modules: the two packages, as an install would put them there.
  await mkdir(join(dir, 'node_modules'))
  await symlink(join(ROOT, 'packages/server'), join(dir, 'node_modules/basalt-server'))
  await symlink(join(ROOT, 'packages/basalt-config'), join(dir, 'node_modules/basalt-config'))
  const doctor = Bun.spawn(
    ['bun', join(ROOT, 'packages/server/src/cli.ts'), 'doctor', dir, '--entry', 'src/main.ts'],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  const report = await new Response(doctor.stdout).text()
  expect({ code: await doctor.exited, report }).toMatchObject({ code: 0 })
  expect(report.split('\n')).toContain(`strict: ${FLAGS.length} of ${FLAGS.length} on`)
})

test('the strict presets hold exactly what the flag table names', async () => {
  const preset = async (name: string) =>
    record(parseJsonc(await Bun.file(join(ROOT, 'packages/server', name)).text()))
  const keys = (kind: string) => FLAGS.filter((flag) => flag.kind === kind).map((flag) => flag.key)
  const every = (kind: string, value: unknown) =>
    Object.fromEntries(keys(kind).map((key) => [key, value]))

  expect(await preset('tsconfig-strict.json')).toEqual({
    compilerOptions: every('tsconfig', true),
  })
  expect(await preset('oxlint-strict.json')).toEqual({
    extends: ['./oxlint.json'],
    rules: every('oxlint', 'error'),
    overrides: [{ files: ['**/test/**', '**/*.test.ts'], rules: every('oxlint', 'off') }],
  })
})
