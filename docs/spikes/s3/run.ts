// Spike S3: does an oxlint `extends` chain through packages in node_modules hold?
// Run from the repo root: bun docs/spikes/s3/run.ts [scratch-dir]
// Needs network access (npm registry, the public basalt-ui repo). Writes only into the scratch dir.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const UI_REF = '9fd882a75d2a3e28780febc09d2b8c5f58a5e60c' // origin/master on the day of the spike: the unreleased 3.0 presets
const UI_PUBLISHED = '2.29.0'
const SHADCN_LINT = '0.2.5'
const OXLINT = ['1.94.0', '1.95.0']
const OXFMT = ['0.79.0', '0.80.0']
const LINKERS = ['hoisted', 'isolated']

const fixtures = join(import.meta.dirname, 'fixtures')
const scratch = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), 's3-')))
const tarballs = join(scratch, 'tarballs')
mkdirSync(tarballs, { recursive: true })

type Json = Record<string, unknown>
type Run = { code: number; out: string }

function run(cmd: string[], cwd: string): Run {
  const result = Bun.spawnSync(cmd, { cwd, env: { ...process.env, NO_COLOR: '1' } })
  return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() }
}

function must(cmd: string[], cwd: string): string {
  const result = run(cmd, cwd)
  if (result.code !== 0) throw new Error(`${cmd.join(' ')} failed in ${cwd}:\n${result.out}`)
  return result.out
}

function put(path: string, content: string | Json): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2))
}

const readJson = (path: string): Json => JSON.parse(readFileSync(path, 'utf8')) as Json

// ── stand-in packages ────────────────────────────────────────────────────────────────────────────

function pack(dir: string, name: string): string {
  const file = join(tarballs, `${name}.tgz`)
  must(['bun', 'pm', 'pack', '--ignore-scripts', '--filename', file], dir)
  return file
}

function packFixture(
  name: 'config' | 'server',
  extendsLine?: string,
  label: string = name,
): string {
  const dir = join(scratch, 'packages', label)
  cpSync(join(fixtures, name), dir, { recursive: true })
  if (extendsLine !== undefined) {
    const path = join(dir, 'oxlint.json')
    put(path, { ...readJson(path), extends: [extendsLine] })
  }
  return pack(dir, label)
}

/** Turns a basalt-ui tarball into a stand-in whose preset extends the base by path. */
function standInUi(tarball: string, label: string, preset: string): string {
  const dir = join(scratch, 'packages', label)
  mkdirSync(dir, { recursive: true })
  must(['tar', '-xzf', tarball, '-C', dir, '--strip-components=1'], dir)
  const path = join(dir, 'configs', preset)
  const config = readJson(path)
  const own = (config['extends'] as string[] | undefined) ?? []
  put(path, { ...config, extends: ['../../basalt-config/oxlint.json', ...own] })
  const manifest = readJson(join(dir, 'package.json'))
  put(join(dir, 'package.json'), {
    ...manifest,
    dependencies: { ...(manifest['dependencies'] as Json), 'basalt-config': '1.0.0' },
    devDependencies: {},
    scripts: {},
  })
  return pack(dir, label)
}

function buildUi30(): string {
  const repo = join(scratch, 'basalt-ui')
  // The public repository the published package names.
  const url = must(['npm', 'view', `basalt-ui@${UI_PUBLISHED}`, 'repository.url'], scratch)
    .trim()
    .replace(/^git\+/, '')
  must(['git', 'clone', '--quiet', '--filter=blob:none', url, repo], scratch)
  must(['git', 'checkout', '--quiet', UI_REF], repo)
  must(['bun', 'install', '--frozen-lockfile', '--ignore-scripts'], repo)
  const pkg = join(repo, 'packages/basalt-ui')
  must(['bun', 'run', 'build'], pkg)
  return pack(pkg, 'basalt-ui-next')
}

function fetchPublishedUi(): string {
  const dir = join(scratch, 'published')
  mkdirSync(dir, { recursive: true })
  must(['npm', 'pack', `basalt-ui@${UI_PUBLISHED}`, '--pack-destination', dir], dir)
  return join(dir, `basalt-ui-${UI_PUBLISHED}.tgz`)
}

const config = packFixture('config')
const server = packFixture('server')
const ui30 = standInUi(buildUi30(), 'ui-30', 'oxlint-app.json')
const ui229 = standInUi(fetchPublishedUi(), 'ui-229', 'oxlint.json')

// ── consumers ────────────────────────────────────────────────────────────────────────────────────

type Chain = {
  name: string
  deps: Record<string, string>
  extendsLine: string
  source: string
  /** plugins the effective config must carry: base plus preset */
  plugins: string[]
  /** diagnostics that prove each level took effect */
  fires: string[]
}

const BASE_PLUGINS = ['typescript', 'import', 'unicorn', 'promise', 'oxc']

const CHAINS: Chain[] = [
  {
    name: 'basalt-server',
    deps: { 'basalt-server': server },
    extendsLine: './node_modules/basalt-server/oxlint.json',
    source: 'server.ts',
    plugins: [...BASE_PLUGINS, 'node'],
    fires: ['eslint(no-var)', 'eslint(no-shadow)', 'node(no-process-env)'],
  },
  {
    name: 'basalt-ui 3.0 app',
    deps: { 'basalt-ui': ui30, '@shadcn/lint': SHADCN_LINT },
    extendsLine: './node_modules/basalt-ui/configs/oxlint-app.json',
    source: 'app.tsx',
    plugins: [...BASE_PLUGINS, 'react', 'jsx-a11y'],
    fires: [
      'eslint(no-var)',
      'react-hooks(rules-of-hooks)',
      'basalt(color-literal)',
      'shadcn(no-raw-colors)',
    ],
  },
  {
    name: 'basalt-ui 2.29.0',
    deps: { 'basalt-ui': ui229 },
    extendsLine: './node_modules/basalt-ui/configs/oxlint.json',
    source: 'app.tsx',
    plugins: [...BASE_PLUGINS, 'react', 'jsx-a11y'],
    fires: ['eslint(no-var)', 'react-hooks(rules-of-hooks)', 'basalt(no-raw-font-size)'],
  },
]

function install(dir: string, linker: string, deps: Record<string, string>, oxlint: string): Run {
  const spec = (value: string): string => (value.endsWith('.tgz') ? `file:${value}` : value)
  put(join(dir, 'package.json'), {
    name: 'consumer',
    private: true,
    type: 'module',
    devDependencies: {
      oxlint,
      ...Object.fromEntries(Object.entries(deps).map(([k, v]) => [k, spec(v)])),
    },
    overrides: { 'basalt-config': `file:${config}` },
  })
  return run(['bun', 'install', '--linker', linker, '--ignore-scripts'], dir)
}

const oxlintBin = (dir: string): string => join(dir, 'node_modules/.bin/oxlint')

/** Every `plugin(rule)` code in unix-format output. */
const codes = (out: string): string[] => [
  ...new Set([...out.matchAll(/\[(?:Error|Warning)\/([^\]]+)\]/g)].map((m) => m[1] as string)),
]

function effective(dir: string): Json | string {
  const result = run([oxlintBin(dir), '--print-config'], dir)
  return result.code === 0 ? (JSON.parse(result.out) as Json) : result.out.trim()
}

const short = (text: string): string =>
  text.replaceAll(scratch, '<scratch>').replace(/\s+/g, ' ').slice(0, 260)

function cell(chain: Chain, linker: string, oxlint: string): void {
  const dir = join(scratch, 'cells', `${chain.name.replace(/\W+/g, '-')}-${linker}-${oxlint}`)
  const label = `| ${chain.name} | ${linker} | ${oxlint} |`
  const installed = install(dir, linker, chain.deps, oxlint)
  if (installed.code !== 0) {
    console.log(`${label} install failed | ${short(installed.out)} |`)
    return
  }
  put(join(dir, '.oxlintrc.json'), { extends: [chain.extendsLine] })
  cpSync(join(fixtures, 'consumer', 'clean.ts'), join(dir, 'src/clean.ts'))
  const clean = run([oxlintBin(dir), '-f', 'unix', 'src'], dir)
  cpSync(join(fixtures, 'consumer', chain.source), join(dir, 'src', chain.source))
  const dirty = run([oxlintBin(dir), '-f', 'unix', 'src'], dir)
  const printed = effective(dir)
  if (typeof printed === 'string') {
    console.log(`${label} FAIL | ${short(printed)} |`)
    return
  }
  const plugins = printed['plugins'] as string[]
  const missing = chain.plugins.filter((p) => !plugins.includes(p))
  const silent = chain.fires.filter((code) => !codes(dirty.out).includes(code))
  const pass = clean.code === 0 && dirty.code === 1 && missing.length === 0 && silent.length === 0
  const jsPlugins = (printed['jsPlugins'] as string[] | undefined) ?? []
  console.log(
    `${label} ${pass ? 'PASS' : 'FAIL'} | exit clean=${clean.code} dirty=${dirty.code}; plugins=${plugins.join(',')}; categories=${JSON.stringify(printed['categories'])}; rules=${Object.keys(printed['rules'] as Json).length}; jsPlugins=${jsPlugins.join(',') || 'none'}; fired=${codes(dirty.out).sort().join(' ')}${silent.length ? `; SILENT ${silent.join(' ')}` : ''}${missing.length ? `; MISSING plugins ${missing.join(',')}` : ''}${clean.code === 0 ? '' : `; ${short(clean.out)}`} |`,
  )

  // What a JS rule sees in `settings` when the preset that sets them is extended.
  if (jsPlugins.length > 0) {
    cpSync(join(fixtures, 'consumer', 'settings-probe.js'), join(dir, 'settings-probe.js'))
    put(join(dir, '.oxlintrc.json'), {
      extends: [chain.extendsLine],
      jsPlugins: ['./settings-probe.js'],
      rules: { 'probe/settings': 'error' },
    })
    const seen = run([oxlintBin(dir), '-f', 'unix', 'src/clean.ts'], dir)
    const preset = readJson(join(dir, chain.extendsLine))
    console.log(
      `  settings: preset file has [${Object.keys((preset['settings'] as Json | undefined) ?? {}).join(',')}], rule sees ${/settings keys=\[[^\]]*\]/.exec(seen.out)?.[0] ?? short(seen.out)}`,
    )
  }
}

console.log(`scratch: ${scratch}`)
console.log('\n## Cells\n\n| Chain | Linker | oxlint | Result | Detail |\n|-|-|-|-|-|')
for (const chain of CHAINS) {
  for (const linker of LINKERS) {
    for (const oxlint of OXLINT) cell(chain, linker, oxlint)
  }
}

// ── other ways to write the preset's own extends line ────────────────────────────────────────────

console.log(`\n## Preset extends line variants (basalt-server chain, oxlint ${OXLINT[0]})\n`)
const VARIANTS = {
  sibling: '../basalt-config/oxlint.json',
  nested: './node_modules/basalt-config/oxlint.json',
  specifier: 'basalt-config/oxlint.json',
}
for (const [label, line] of Object.entries(VARIANTS)) {
  const tarball = packFixture('server', line, `server-${label}`)
  for (const linker of LINKERS) {
    const dir = join(scratch, 'variants', `${label}-${linker}`)
    install(dir, linker, { 'basalt-server': tarball }, OXLINT[0] as string)
    put(join(dir, '.oxlintrc.json'), { extends: ['./node_modules/basalt-server/oxlint.json'] })
    cpSync(join(fixtures, 'consumer', 'clean.ts'), join(dir, 'src/clean.ts'))
    const result = run([oxlintBin(dir), 'src'], dir)
    console.log(
      `- \`${line}\` ${linker}: exit ${result.code}${result.code === 0 ? '' : ` (${short(result.out)})`}`,
    )
  }
}

// The base as a peer of the preset instead of a dependency.
{
  const dir = join(scratch, 'packages', 'server-peer')
  cpSync(join(fixtures, 'server'), dir, { recursive: true })
  const manifest = readJson(join(dir, 'package.json'))
  delete manifest['dependencies']
  put(join(dir, 'package.json'), { ...manifest, peerDependencies: { 'basalt-config': '1.0.0' } })
  const tarball = pack(dir, 'server-peer')
  for (const linker of LINKERS) {
    const consumer = join(scratch, 'variants', `peer-${linker}`)
    install(consumer, linker, { 'basalt-server': tarball }, OXLINT[0] as string)
    put(join(consumer, '.oxlintrc.json'), {
      extends: ['./node_modules/basalt-server/oxlint.json'],
    })
    cpSync(join(fixtures, 'consumer', 'clean.ts'), join(consumer, 'src/clean.ts'))
    const result = run([oxlintBin(consumer), 'src'], consumer)
    console.log(`- base as a peerDependency, ${linker}: exit ${result.code}`)
  }
}

// A 3.0 consumer that does not declare the optional peer the preset names in jsPlugins.
{
  const consumer = join(scratch, 'variants', 'no-shadcn')
  install(consumer, 'isolated', { 'basalt-ui': ui30 }, OXLINT[1] as string)
  put(join(consumer, '.oxlintrc.json'), {
    extends: ['./node_modules/basalt-ui/configs/oxlint-app.json'],
  })
  cpSync(join(fixtures, 'consumer', 'clean.ts'), join(consumer, 'src/clean.ts'))
  const result = run([oxlintBin(consumer), 'src'], consumer)
  console.log(
    `- 3.0 preset, consumer without @shadcn/lint: exit ${result.code} (${short(result.out)})`,
  )
}

// The 3.0 preset as built, without the base: what the base adds to a frontend.
{
  const consumer = join(scratch, 'variants', 'ui-30-alone')
  install(
    consumer,
    'isolated',
    { 'basalt-ui': join(tarballs, 'basalt-ui-next.tgz'), '@shadcn/lint': SHADCN_LINT },
    OXLINT[1] as string,
  )
  put(join(consumer, '.oxlintrc.json'), {
    extends: ['./node_modules/basalt-ui/configs/oxlint-app.json'],
  })
  cpSync(join(fixtures, 'consumer', 'app.tsx'), join(consumer, 'src/app.tsx'))
  const result = run([oxlintBin(consumer), '-f', 'unix', 'src'], consumer)
  const printed = effective(consumer)
  const count = typeof printed === 'string' ? printed : Object.keys(printed['rules'] as Json).length
  console.log(
    `- 3.0 preset alone, without the base: rules=${count}; fired=${codes(result.out).sort().join(' ')}`,
  )
}

// ── workspace consumer: the app, not the root, declares the preset ───────────────────────────────

console.log('\n## Workspace consumer (isolated)\n')
{
  const root = join(scratch, 'workspace')
  put(join(root, 'package.json'), {
    name: 'root',
    private: true,
    workspaces: ['apps/*'],
    devDependencies: { oxlint: OXLINT[0] },
    overrides: { 'basalt-config': `file:${config}` },
  })
  put(join(root, 'apps/api/package.json'), {
    name: 'api',
    private: true,
    devDependencies: { 'basalt-server': `file:${server}` },
  })
  must(['bun', 'install', '--linker', 'isolated', '--ignore-scripts'], root)
  cpSync(join(fixtures, 'consumer', 'clean.ts'), join(root, 'apps/api/src/clean.ts'))
  const bin = oxlintBin(root)
  put(join(root, 'apps/api/.oxlintrc.json'), {
    extends: ['./node_modules/basalt-server/oxlint.json'],
  })
  const app = run([bin, 'src'], join(root, 'apps/api'))
  console.log(
    `- config in apps/api, \`./node_modules/basalt-server/oxlint.json\`: exit ${app.code}`,
  )
  put(join(root, '.oxlintrc.json'), { extends: ['./node_modules/basalt-server/oxlint.json'] })
  const top = run([bin, '-c', '.oxlintrc.json', 'apps'], root)
  console.log(
    `- config at the root, preset declared only by apps/api: exit ${top.code} (${short(top.out)})`,
  )
}

// ── merge semantics: local files, no install ─────────────────────────────────────────────────────

const probeBins: Record<string, string> = {}
for (const [i, version] of OXLINT.entries()) {
  const dir = join(scratch, 'tools', version)
  put(join(dir, 'package.json'), {
    private: true,
    devDependencies: { oxlint: version, oxfmt: OXFMT[i] },
  })
  must(['bun', 'install', '--ignore-scripts'], dir)
  probeBins[version] = join(dir, 'node_modules/.bin')
}

const VIOLATIONS = 'var a = 1\nif (a == 2) console.log(a)\ndebugger\nexport {}\n'

function probe(bin: string, name: string, files: Record<string, string | Json>): void {
  const dir = join(scratch, 'probes', bin.split('/').at(-3) as string, name.replace(/\W+/g, '-'))
  put(join(dir, 'src/a.ts'), VIOLATIONS)
  for (const [path, content] of Object.entries(files)) put(join(dir, path), content)
  const lint = run([join(bin, 'oxlint'), '-f', 'unix', 'src'], dir)
  const printed = run([join(bin, 'oxlint'), '--print-config'], dir)
  const found = [...lint.out.matchAll(/\[(Error|Warning)\/([^\]]+)\]/g)]
    .map((m) => `${m[2]}=${m[1]}`)
    .sort()
  let summary = short(lint.out)
  if (printed.code === 0) {
    const c = JSON.parse(printed.out) as Json
    summary = `plugins=${(c['plugins'] as string[]).join(',')} categories=${JSON.stringify(c['categories'])} env=${JSON.stringify(c['env'])} globals=${JSON.stringify(c['globals'])} ignorePatterns=${JSON.stringify(c['ignorePatterns'])} eqeqeq=${JSON.stringify((c['rules'] as Json)['eqeqeq'])}`
  }
  console.log(`- ${name}: exit ${lint.code}; ${found.join(' ') || 'no diagnostics'}\n  ${summary}`)
}

const rules = (r: Json): Json => ({ rules: r })

for (const version of OXLINT) {
  const bin = probeBins[version] as string
  console.log(`\n## Merge probes, oxlint ${version}\n`)
  probe(bin, 'plugins: three levels each declare a list', {
    'base.json': { plugins: ['import'] },
    'mid.json': { extends: ['./base.json'], plugins: ['node'] },
    '.oxlintrc.json': { extends: ['./mid.json'], plugins: [] },
  })
  probe(bin, 'plugins: the consumer omits the key', {
    'base.json': { plugins: ['import'] },
    '.oxlintrc.json': { extends: ['./base.json'] },
  })
  probe(bin, 'rules: nearest level wins', {
    'base.json': rules({ 'no-var': 'error', 'no-debugger': 'error', 'no-console': 'error' }),
    'mid.json': { extends: ['./base.json'], rules: { 'no-var': 'warn', 'no-console': 'warn' } },
    '.oxlintrc.json': { extends: ['./mid.json'], rules: { 'no-var': 'off' } },
  })
  probe(bin, 'rules: later extends entry wins', {
    'a.json': rules({ 'no-var': 'error' }),
    'b.json': rules({ 'no-var': 'warn' }),
    '.oxlintrc.json': { extends: ['./a.json', './b.json'] },
  })
  probe(bin, 'rules: severity only drops the inherited options', {
    'base.json': rules({ eqeqeq: ['error', 'smart'] }),
    '.oxlintrc.json': { extends: ['./base.json'], rules: { eqeqeq: 'warn' } },
  })
  probe(bin, 'overrides: a base override beats a consumer top-level rule', {
    'base.json': { overrides: [{ files: ['**/*.ts'], rules: { 'no-console': 'off' } }] },
    '.oxlintrc.json': { extends: ['./base.json'], rules: { 'no-console': 'error' } },
  })
  probe(bin, 'overrides: the consumer override beats the base override', {
    'base.json': { overrides: [{ files: ['**/*.ts'], rules: { 'no-console': 'off' } }] },
    '.oxlintrc.json': {
      extends: ['./base.json'],
      overrides: [{ files: ['**/*.ts'], rules: { 'no-console': 'warn' } }],
    },
  })
  probe(bin, 'categories: inherited and merged per key', {
    'base.json': { categories: { correctness: 'error', suspicious: 'error' } },
    'mid.json': { extends: ['./base.json'], categories: { correctness: 'warn' } },
    '.oxlintrc.json': { extends: ['./mid.json'] },
  })
  probe(bin, 'categories: an inherited explicit rule beats a category', {
    'base.json': rules({ 'no-debugger': 'error' }),
    '.oxlintrc.json': { extends: ['./base.json'], categories: { correctness: 'off' } },
  })
  probe(bin, 'env, globals, ignorePatterns of an extended file', {
    'base.json': {
      env: { node: true },
      globals: { FOO: 'readonly' },
      ignorePatterns: ['src/**'],
      rules: { 'no-var': 'error' },
    },
    '.oxlintrc.json': { extends: ['./base.json'] },
  })
  probe(bin, 'options of an extended file (denyWarnings)', {
    'base.json': { options: { denyWarnings: true }, rules: { 'no-var': 'warn' } },
    '.oxlintrc.json': { extends: ['./base.json'], categories: { correctness: 'off' } },
  })
}

// ── which file wins a relative path, and where jsPlugins resolve from ────────────────────────────

console.log('\n## Resolution probes (hand-built store, oxlint ' + OXLINT[0] + ')\n')
{
  const bin = probeBins[OXLINT[0] as string] as string
  const dir = join(scratch, 'resolution')
  const store = join(dir, 'store/preset/node_modules')
  const plugin = (name: string): string =>
    `export default { meta: { name: '${name}' }, rules: { hit: { create: (c) => ({ Program: (node) => c.report({ node, message: 'loaded' }) }) } } }\n`
  const dependency = (at: string, name: string): void => {
    put(join(at, name, 'package.json'), { name, type: 'module', exports: './index.js' })
    put(join(at, name, 'index.js'), plugin(name))
  }
  put(join(store, 'basalt-config/oxlint.json'), rules({ 'no-var': 'error' }))
  put(
    join(dir, 'consumer/node_modules/basalt-config/oxlint.json'),
    rules({ 'no-debugger': 'error' }),
  )
  put(join(store, 'preset/oxlint.json'), { extends: ['../basalt-config/oxlint.json'] })
  put(join(store, 'preset/js.json'), {
    jsPlugins: ['own-plugin'],
    rules: { 'own-plugin/hit': 'error' },
  })
  put(join(store, 'preset/js-app.json'), {
    jsPlugins: ['app-plugin'],
    rules: { 'app-plugin/hit': 'error' },
  })
  dependency(store, 'own-plugin')
  dependency(join(dir, 'consumer/node_modules'), 'app-plugin')
  symlinkSync(join(store, 'preset'), join(dir, 'consumer/node_modules/preset'))
  put(join(dir, 'consumer/src/a.ts'), VIOLATIONS)
  put(join(store, 'preset/local-plugin.js'), plugin('local-plugin'))
  put(join(store, 'preset/js-path.json'), {
    jsPlugins: ['./local-plugin.js'],
    rules: { 'local-plugin/hit': 'error' },
  })
  const cases = {
    'jsPlugin written as a path inside the preset package': 'js-path.json',
    'relative extends through a symlinked package': 'oxlint.json',
    'jsPlugin visible only to the preset package': 'js.json',
    'jsPlugin visible only to the consumer': 'js-app.json',
  }
  for (const [name, file] of Object.entries(cases)) {
    put(join(dir, 'consumer/.oxlintrc.json'), {
      extends: [`./node_modules/preset/${file}`],
      categories: { correctness: 'off' },
    })
    const result = run([join(bin, 'oxlint'), '-f', 'unix', 'src'], join(dir, 'consumer'))
    console.log(
      `- ${name}: exit ${result.code}; ${codes(result.out).join(' ') || short(result.out)}`,
    )
  }
}

// ── oxfmt ────────────────────────────────────────────────────────────────────────────────────────

for (const [i, version] of OXFMT.entries()) {
  const bin = join(probeBins[OXLINT[i] as string] as string, 'oxfmt')
  console.log(`\n## oxfmt ${version}\n`)
  const source = 'export const a = "x";\n'
  const attempt = (name: string, files: Record<string, string | Json>): void => {
    const dir = join(scratch, 'oxfmt', version, name.replace(/\W+/g, '-'))
    put(
      join(dir, 'node_modules/basalt-config/package.json'),
      readJson(join(fixtures, 'config/package.json')),
    )
    cpSync(join(fixtures, 'config/oxfmt.json'), join(dir, 'node_modules/basalt-config/oxfmt.json'))
    put(join(dir, 'a.ts'), source)
    for (const [path, content] of Object.entries(files)) put(join(dir, path), content)
    const result = run([bin, 'a.ts'], dir)
    const after = readFileSync(join(dir, 'a.ts'), 'utf8').trim()
    console.log(
      `- ${name}: exit ${result.code}; result \`${after}\`${result.code === 0 ? '' : ` (${short(result.out)})`}`,
    )
  }
  attempt('extends in .oxfmtrc.json', {
    '.oxfmtrc.json': { extends: ['./node_modules/basalt-config/oxfmt.json'] },
  })
  attempt('oxfmt.config.ts importing the shared JSON', {
    'package.json': { type: 'module' },
    'oxfmt.config.ts':
      "import base from 'basalt-config/oxfmt.json' with { type: 'json' }\n\nexport default { ...base }\n",
  })
  // The flag form: no repo file at all, so no key of its own can be added next to the shared ones.
  const dir = join(scratch, 'oxfmt', version, 'flag')
  cpSync(join(fixtures, 'config/oxfmt.json'), join(dir, 'node_modules/basalt-config/oxfmt.json'))
  put(join(dir, 'a.ts'), source)
  const flagged = run([bin, '-c', 'node_modules/basalt-config/oxfmt.json', 'a.ts'], dir)
  console.log(
    `- \`oxfmt -c node_modules/basalt-config/oxfmt.json\`: exit ${flagged.code}; result \`${readFileSync(join(dir, 'a.ts'), 'utf8').trim()}\``,
  )
}
