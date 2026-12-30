import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const tool = resolve(import.meta.dir, '../src/apple/mac-release.sh')
const TEAM = 'FAKETEAM01'
const KEY_ID = 'FAKEKEYID1'
const DAY = 86_400_000

/**
 * The Apple tools as far as the script depends on them, so the test runs on Linux. A "Mach-O" file starts with that word, a
 * property list is JSON, and a signature is a file beside the code (<file>.sig, <bundle>/.sig) that travels with it.
 */
const STUBS: Record<string, string> = {
  file: 'head -c 6 "$2" | grep -q Mach-O && echo "Mach-O 64-bit executable arm64" || echo data',
  xattr: ':',
  ditto: `case "$1 $2" in
  "-c -k") shift 4; tar -cf "$2" -C "$(dirname "$1")" "$(basename "$1")" ;;
  "-x -k") [ "$(uname)" = Linux ] || mac="--options !mac-ext"; tar \${mac:-} -xf "$3" -C "$4" ;;
  *) cp -R "$1" "$2" ;;
esac`,
  plutil: `case "$1" in
  -convert) cat "$5" >"$4" ;;
  -extract) jq -e -r --arg key "$2" '.[$key] // empty' "$6" ;;
esac`,
  security: `case "$1" in
  find-identity) echo "  1) ABCDEF0123 \\"Developer ID Application: Someone ($STUB_TEAM)\\"" ;;
  cms) cat "$4" ;;
esac`,
  codesign: `target="\${@: -1}"
sig="$target.sig"; [ ! -d "$target" ] || sig="$target/.sig"
hash() {
  if [ -d "$target" ]; then (cd "$target" && find . -type f ! -name '*.sig' ! -name '*.ents' ! -name .ticket | LC_ALL=C sort | xargs cat | cksum | tr -d ' ')
  else cksum <"$target" | tr -d ' '; fi
}
case " $* " in
  *" --sign "*)
    echo "$*" >>"$STUB/codesign.log"
    rm -f "$sig.ents"
    ents=""; flags="0x0(none)"; stamp="Timestamp=today"; prev=""
    for word; do
      [ "$prev" != --entitlements ] || cp "$word" "$sig.ents"
      [ "$prev" != --options ] || flags="0x10000(runtime)"
      prev="$word"
    done
    case "$target" in *"\${STUB_NO_TIMESTAMP:-/none}") stamp="Signed Time=today" ;; esac
    printf '%s\\n' "Authority=Developer ID Application: Someone ($STUB_TEAM)" "TeamIdentifier=$STUB_TEAM" "flags=$flags" "$stamp" >"$sig" ;;
  *" --verify "*) echo "verify $target" >>"$STUB/codesign-read.log"; [ -e "$sig" ] || { echo "$target: not signed by $STUB_TEAM"; exit 1; } ;;
  *" --entitlements "*)
    echo "claims $target" >>"$STUB/codesign-read.log"
    if [ -e "$sig.ents" ]; then cat "$sig.ents"; elif [ ! -e "$sig" ]; then echo "$target: code object is not signed at all" >&2; exit 1; fi ;;
  *) echo "facts $target" >>"$STUB/codesign-read.log"; cat "$sig" >&2 && echo "CDHash=$(hash)" >&2 ;;
esac`,
  xcrun: `echo "$*" >>"$STUB/xcrun.log"
target="$3"; ticket="$target.ticket"; [ ! -d "$target" ] || ticket="$target/.ticket"
case "$1 $2" in
  "notarytool submit")
    while [ "$1" != --key ]; do shift; done
    { head -n 1 "$2"; ls -l "$2" | cut -c1-10; } >"$STUB/key-seen"
    n=$(($(cat "$STUB/count" 2>/dev/null || echo 0) + 1)); echo $n >"$STUB/count"
    echo "{\\"id\\":\\"sub-$n\\"}" ;;
  "notarytool wait")
    if [ -e "$STUB/slow" ]; then echo '{"message":"Timeout of 1 second(s) was reached before processing completed."}' >&2; exit 1; fi
    echo "{\\"id\\":\\"$3\\",\\"status\\":\\"$(cat "$STUB/verdict" 2>/dev/null || echo Accepted)\\"}" ;;
  "notarytool log") echo "the log of $3 for $STUB_TEAM" ;;
  "stapler staple")
    if [ -e "$STUB/late" ]; then rm "$STUB/late"; exit 65; fi
    echo ticket >"$ticket" ;;
  "stapler validate") [ -e "$ticket" ] ;;
esac`,
  spctl: `target="\${@: -1}"; ticket="$target.ticket"; [ ! -d "$target" ] || ticket="$target/.ticket"
[ -e "$ticket" ] && echo "source=Notarized Developer ID" || { echo "rejected, origin=($STUB_TEAM)"; exit 3; }`,
  hdiutil: `echo "$1" >>"$STUB/hdiutil.log"
case "$1" in
  create) tar -cf "\${@: -1}" -C "$5" . && echo "$$" >>"\${@: -1}" ;;
  attach) tar -xf "$7" -C "$6" 2>/dev/null || [ -n "$(ls "$6")" ] ;;
esac`,
  generate_appcast: `cp "$2" "$STUB/sparkle-key"; feed="\${@: -1}"; prefix="$5"
archive="$(cd "$feed" && ls | grep -E '\\.(zip|dmg)$')"
[ -e "$feed/\${archive%.*}.md" ] || exit 1
echo "<item><sparkle:version>42</sparkle:version><description>notes</description>
<enclosure url=\\"$prefix$archive\\" sparkle:edSignature=\\"SIG\\"/></item>" >"$feed/appcast.xml"`,
  sign_update: 'echo "$*" >>"$STUB/sign_update.log"; [ -z "${STUB_BAD_FEED:-}" ]',
  'tauri-cli': `echo "$1 $2 $5 $6 key=$(cat "$4") password=[\${TAURI_SIGNING_PRIVATE_KEY_PASSWORD-unset}] env=[\${TAURI_SIGNING_PRIVATE_KEY-unset}]" >>"$STUB/tauri.log"
echo signature >"$7.sig"`,
  'secrets-run': 'echo "$2" >>"$STUB/secrets.log"; cat "$STUB/secret-${2##*/}"',
}

const PEM_LABEL = ['PRIVATE', 'KEY'].join(' ')
const PEM = `-----BEGIN ${PEM_LABEL}----- ${'A'.repeat(70)} -----END ${PEM_LABEL}-----`

let root = ''

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'mac-release-'))
  // One set for all tests: macOS checks every new executable at its first start.
  await Promise.all(
    Object.entries(STUBS).map(([name, text]) =>
      executable(join(root, 'bin', name), `#!/usr/bin/env bash\n${text}\n`),
    ),
  )
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function executable(path: string, text: string): Promise<void> {
  await Bun.write(path, text)
  await chmod(path, 0o755)
}

type Config = Record<string, unknown>

/** An unsigned app with two executables, a framework with a helper, and a Mac of its own to release it on. */
async function mac(config: Config = {}) {
  const dir = await mkdtemp(join(root, 'mac-'))
  const stub = join(dir, 'stub')
  const app = join(dir, 'build/Demo App.app')
  const contents = join(app, 'Contents')
  const framework = join(contents, 'Frameworks/Kit.framework/Versions/B')
  await mkdir(stub)
  const plist = (name: string) => ({
    CFBundleExecutable: name,
    CFBundleIdentifier: 'com.example.demo',
  })
  await Bun.write(
    join(contents, 'Info.plist'),
    JSON.stringify({
      ...plist('Demo'),
      CFBundleShortVersionString: '1.2.3',
      CFBundleVersion: '42',
    }),
  )
  // No shebang: bash runs it, and the first word is what the stub of file looks for.
  await executable(join(contents, 'MacOS/Demo'), 'Mach-O() { :; }\n')
  await executable(
    join(contents, 'MacOS/demo-cli'),
    'Mach-O() { :; }\nenv >"$STUB/cli-env"\necho "demo 1.2.3"\n',
  )
  await executable(join(framework, 'Kit'), 'Mach-O kit')
  await executable(join(framework, 'Helper'), 'Mach-O helper')
  await executable(join(framework, 'Up.app/Contents/MacOS/Up'), 'Mach-O up')
  await Bun.write(join(framework, 'Up.app/Contents/Info.plist'), JSON.stringify(plist('Up')))
  await Bun.write(join(contents, 'Resources/readme.txt'), 'text')
  await Bun.write(
    join(dir, 'release.json'),
    JSON.stringify({
      app: 'build/Demo App.app',
      versionCommand: ['Contents/MacOS/demo-cli'],
      ...config,
    }),
  )
  const base: Record<string, string> = {
    PATH: `${join(root, 'bin')}:${dirname(Bun.which('jq') ?? '/usr/bin/jq')}:/usr/bin:/bin:/usr/sbin`,
    HOME: dir,
    TMPDIR: dir,
    STUB: stub,
    STUB_TEAM: TEAM,
    // A Mac's tar would fold a ._ file into its neighbour.
    COPYFILE_DISABLE: '1',
    STAPLE_RETRY_SECONDS: '0',
    APPLE_TEAM_ID: TEAM,
    ASC_KEY_P8: PEM,
    ASC_KEY_ID: KEY_ID,
    ASC_ISSUER_ID: 'fake-issuer',
  }
  const run = async (args: string[], extra: Record<string, string> = {}) => {
    const [verb = '', ...rest] = args
    const proc = Bun.spawn([tool, verb, '--config', join(dir, 'release.json'), ...rest], {
      cwd: root,
      env: { ...base, ...extra },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    // Whatever a run says and however it ends: no team or key id, and nothing left in the temporary directory.
    expect(stdout + stderr).not.toContain(TEAM)
    expect(stdout + stderr).not.toContain(KEY_ID)
    expect((await readdir(dir)).filter((name) => name.startsWith('basalt-mac-release'))).toEqual([])
    return { stdout: stdout.trim(), stderr, code }
  }
  const ok = async (args: string[], extra: Record<string, string> = {}) => {
    const result = await run(args, extra)
    expect(result.code, result.stderr).toBe(0)
    return result
  }
  const log = async (name: string): Promise<string[]> => {
    const path = Bun.file(join(stub, name))
    return (await path.exists()) ? (await path.text()).trim().split('\n') : []
  }
  const calls = async (start: string) =>
    (await log('xcrun.log')).filter((line) => line.startsWith(start))
  const write = (name: string, value: unknown) =>
    Bun.write(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value))
  /** What each codesign call signed, relative to the app. */
  const signed = async () =>
    (await log('codesign.log')).map(
      (line) => line.slice(line.indexOf('Demo App.app') + 13) || 'app',
    )
  return { dir, stub, app, contents, framework, run, ok, log, calls, write, signed }
}

const claims = async (app: string) => Bun.file(join(app, '.sig.ents')).json()

describe('basalt-mac-release config', () => {
  test('refuses an unknown key, a bad value and a flag of another verb', async () => {
    const cases: Array<[Config, string]> = [
      [{ identity: 'x' }, 'unknown key identity'],
      [{ pack: { kind: 'zip', updates: 'none' } }, 'unknown key pack.updates'],
      [{ pack: { kind: 'zi' } }, 'pack.kind must be'],
      [{ expect: { executables: 'Demo' } }, 'expect.executables must be'],
      [{ versionCommand: 'demo-cli' }, 'versionCommand must be'],
      [{ app: 'build/Demo' }, 'app must be'],
    ]
    for (const [config, message] of cases) {
      const { run } = await mac(config)
      const { code, stderr } = await run(['sign'])
      expect({ code, stderr }).toEqual({ code: 2, stderr: expect.stringContaining(message) })
    }
    const { run, log } = await mac()
    expect((await run(['sign', '--resume', 'sub-1'])).code).toBe(2)
    expect((await run(['build'])).code).toBe(2)
    expect(await log('codesign.log')).toEqual([])
  })
})

describe('basalt-mac-release sign', () => {
  test('signs nested code deepest first and the app last, never --deep', async () => {
    const { ok, log, signed } = await mac({
      expect: { executables: ['Contents/MacOS/Demo', 'Contents/MacOS/demo-cli'], entitlements: [] },
    })
    await ok(['sign'])
    // Neither Up nor Kit nor Demo on its own: codesign takes a main executable for its bundle.
    expect(await signed()).toEqual([
      'Contents/Frameworks/Kit.framework/Versions/B/Helper',
      'Contents/Frameworks/Kit.framework/Versions/B/Up.app',
      'Contents/Frameworks/Kit.framework',
      'Contents/MacOS/demo-cli',
      'app',
    ])
    for (const line of await log('codesign.log')) {
      expect(line).toStartWith('--force --options runtime --timestamp --sign ABCDEF0123')
      expect(line).not.toContain('--deep')
    }
  })

  test('a piece keeps its entitlements without get-task-allow', async () => {
    const { ok, framework, app, write } = await mac({ entitlements: 'app.entitlements' })
    const debug = { 'com.apple.security.get-task-allow': true }
    await write('app.entitlements', { ...debug, 'com.apple.security.device.audio-input': true })
    await Bun.write(join(framework, 'Helper.sig'), 'ad hoc')
    await Bun.write(
      join(framework, 'Helper.sig.ents'),
      JSON.stringify({ ...debug, 'com.example.keep': true }),
    )
    await ok(['sign'])
    expect(await Bun.file(join(framework, 'Helper.sig.ents')).json()).toEqual({
      'com.example.keep': true,
    })
    expect(await claims(app)).toEqual({ 'com.apple.security.device.audio-input': true })
  })

  test('embeds a profile with its entitlement, or neither', async () => {
    const restricted = 'com.apple.developer.usernotifications.time-sensitive'
    const profile = {
      ProvisionsAllDevices: true,
      Platform: ['OSX'],
      ExpirationDate: new Date(Date.now() + DAY).toISOString(),
      Entitlements: {
        [restricted]: true,
        'com.apple.application-identifier': `${TEAM}.com.example.demo`,
        'com.apple.developer.team-identifier': TEAM,
      },
    }
    const { ok, run, app, write, dir } = await mac({
      entitlements: 'app.entitlements',
      profileEnv: 'DEMO_PROFILE',
      expect: { entitlements: [restricted, 'com.example.plain'] },
    })
    const embedded = Bun.file(join(app, 'Contents/embedded.provisionprofile'))
    await write('app.entitlements', { [restricted]: true, 'com.example.plain': true })
    await write('demo.provisionprofile', profile)

    await ok(['sign'], { DEMO_PROFILE: join(dir, 'demo.provisionprofile') })
    expect(await embedded.json()).toEqual(profile)
    expect(await claims(app)).toHaveProperty([restricted])

    await ok(['sign'])
    expect(await embedded.exists()).toBe(false)
    expect(await claims(app)).toEqual({ 'com.example.plain': true })
    expect((await run(['verify', '--release'])).stderr).toContain(
      'a release needs the one of DEMO_PROFILE',
    )

    const encoded = (value: unknown) => ({ DEMO_PROFILE: btoa(JSON.stringify(value)) })
    await ok(['sign'], encoded(profile))
    const old = await run(['sign'], encoded({ ...profile, ExpirationDate: '2020-01-01T00:00:00Z' }))
    expect(old).toMatchObject({ code: 1, stderr: expect.stringContaining('expired on 2020') })
    const other = { ...profile, Entitlements: { ...profile.Entitlements, [restricted]: undefined } }
    expect((await run(['sign'], encoded(other))).stderr).toContain(
      'does not grant every entitlement',
    )
  })
})

describe('basalt-mac-release verify', () => {
  test('fails on a nested piece without a secure timestamp', async () => {
    const { run } = await mac()
    const { code, stderr } = await run(['sign'], { STUB_NO_TIMESTAMP: 'Versions/B/Helper' })
    expect(code).toBe(1)
    expect(stderr).toContain('Kit.framework/Versions/B/Helper: no secure timestamp')
  })

  test('holds the app to the expect lists and to the version its command prints', async () => {
    const { ok, run, contents, write } = await mac()
    await ok(['sign'])
    await ok(['verify', '--developer-id'])
    const expected = { entitlements: ['com.example.gone'], executables: ['Contents/MacOS/other'] }
    await write('release.json', { app: 'build/Demo App.app', expect: expected })
    const { code, stderr } = await run(['verify', '--developer-id'])
    expect(code).toBe(1)
    expect(stderr).toContain('expected entitlement com.example.gone is missing')
    expect(stderr).toContain('expected executable Contents/MacOS/other is missing')
    await write('release.json', {
      app: 'build/Demo App.app',
      versionCommand: ['Contents/MacOS/demo-cli'],
    })
    await Bun.write(join(contents, 'MacOS/demo-cli'), 'Mach-O() { :; }\necho "demo 1.2.2"\n')
    expect((await run(['verify'])).stderr).toContain(
      "versionCommand says 'demo 1.2.2', the bundle is 1.2.3",
    )
  })

  test('--release asks for the ticket, and the app never sees a credential', async () => {
    const { ok, run, log } = await mac()
    await ok(['sign'])
    const { code, stderr } = await run(['verify', '--release'])
    expect(code).toBe(1)
    expect(stderr).toContain('no valid stapled ticket')
    expect((await log('cli-env')).join('\n')).not.toMatch(/ASC_KEY_P8|APPLE_TEAM_ID/)
  })
})

describe('basalt-mac-release notarize', () => {
  test('a second run on the same bytes waits on the stored id, changed bytes are submitted anew', async () => {
    const { ok, run, stub, app, calls, contents, log } = await mac()
    await ok(['sign'])
    await Bun.write(join(stub, 'slow'), '')
    const first = await run(['notarize'])
    expect(first).toMatchObject({ code: 1, stderr: expect.stringContaining('id sub-1') })
    expect(first.stderr).toContain('no verdict on sub-1 yet')
    expect(await Bun.file(`${app}.notary.json`).json()).toMatchObject({ id: 'sub-1' })
    expect(await log('key-seen')).toEqual([`-----BEGIN ${PEM_LABEL}-----`, '-rw-------'])

    await rm(join(stub, 'slow'))
    await Bun.write(join(stub, 'late'), '')
    await ok(['notarize'])
    await ok(['notarize'])
    expect(await calls('notarytool submit')).toHaveLength(1)
    expect((await calls('notarytool wait')).map((line) => line.split(' ')[2])).toEqual([
      'sub-1',
      'sub-1',
    ])
    expect(await calls('stapler staple')).toHaveLength(2)

    await rm(join(app, '.ticket'))
    await Bun.write(join(contents, 'Resources/readme.txt'), 'changed')
    await ok(['sign'])
    await ok(['notarize'])
    expect(await calls('notarytool submit')).toHaveLength(2)
  })

  test('--resume waits on the named id and calls no codesign', async () => {
    const { ok, calls, log, stub } = await mac()
    await ok(['sign'])
    await rm(join(stub, 'codesign.log'))
    await rm(join(stub, 'codesign-read.log'))
    await ok(['notarize', '--resume', 'sub-9'])
    expect(await calls('notarytool submit')).toEqual([])
    expect(await calls('notarytool wait')).toEqual([expect.stringContaining('wait sub-9 ')])
    expect([...(await log('codesign.log')), ...(await log('codesign-read.log'))]).toEqual([])
  })

  test('fails on Invalid, shows the log and staples nothing', async () => {
    const { ok, run, stub, calls } = await mac()
    await ok(['sign'])
    await Bun.write(join(stub, 'verdict'), 'Invalid')
    const { code, stderr } = await run(['notarize'])
    expect(code).toBe(1)
    expect(stderr).toContain('the log of sub-1 for <redacted>')
    expect(stderr).toContain('sub-1 is Invalid')
    expect(await calls('stapler staple')).toEqual([])
  })

  test('submits no unsigned app, and reads what the environment lacks through secrets-run', async () => {
    const { ok, run, stub, calls, log } = await mac()
    expect((await run(['notarize'])).code).toBe(1)
    expect(await calls('notarytool submit')).toEqual([])
    await ok(['sign'])
    const missing = await run(['notarize'], { ASC_KEY_ID: '' })
    expect(missing.stderr).toContain('ASC_KEY_ID is not set')
    await Bun.write(join(stub, 'secret-asc-key-id'), KEY_ID)
    await ok(['notarize'], { ASC_KEY_ID: '', APPLE_CREDENTIALS_ITEM: 'item' })
    expect(await log('secrets.log')).toEqual(['item/asc-key-id'])
  })
})

describe('basalt-mac-release pack', () => {
  const released = async (pack: Config) => {
    const host = await mac({ pack })
    await host.ok(['sign'])
    await host.ok(['notarize'])
    return host
  }

  test('packs no unstapled app', async () => {
    const { ok, run, dir } = await mac({ pack: { kind: 'zip' } })
    await ok(['sign'])
    const { code, stdout } = await run(['pack'])
    expect({ code, stdout }).toEqual({ code: 1, stdout: '' })
    expect(await Bun.file(join(dir, 'dist/Demo-App-1.2.3.zip')).exists()).toBe(false)
  })

  test('zip with a Sparkle appcast', async () => {
    const { ok, run, dir, log, write } = await released({ kind: 'zip', update: 'sparkle' })
    await write('notes.md', '* Better.\n')
    const args = [
      'pack',
      '--notes',
      join(dir, 'notes.md'),
      '--url-prefix',
      'https://example.com/v1',
    ]
    const key = { SPARKLE_ED_PRIVATE_KEY: 'sparkle-secret' }
    expect((await run(['pack'], key)).code).toBe(2)
    expect((await run(args, { ...key, STUB_BAD_FEED: '1' })).stderr).toContain(
      'sign_update rejects',
    )
    expect(await Bun.file(join(dir, 'dist/appcast.xml')).exists()).toBe(false)
    const { stdout } = await ok(args, key)
    expect(stdout.split('\n')).toEqual([
      join(dir, 'dist/Demo-App-1.2.3.zip'),
      join(dir, 'dist/appcast.xml'),
    ])
    expect(await Bun.file(join(dir, 'dist/appcast.xml')).text()).toContain(
      'url="https://example.com/v1/Demo-App-1.2.3.zip"',
    )
    expect(await log('sparkle-key')).toEqual(['sparkle-secret'])
    expect((await log('sign_update.log')).at(-1)).toMatch(
      /^--verify --ed-key-file \S+ \S+\.zip SIG$/,
    )

    await Bun.write(join(dir, 'sparkle.key'), 'from-file')
    await chmod(join(dir, 'sparkle.key'), 0o644)
    const file = { SPARKLE_KEY_FILE: join(dir, 'sparkle.key') }
    expect((await run(args, file)).stderr).toContain('must be mode 0600')
    await chmod(join(dir, 'sparkle.key'), 0o600)
    await ok(args, file)
    expect(await log('sparkle-key')).toEqual(['from-file'])
  })

  test('dmg: signed, notarized and stapled, and a stopped run goes on with the same file', async () => {
    const { ok, run, dir, stub, log, calls, signed } = await released({ kind: 'dmg' })
    const dmg = join(dir, 'dist/Demo-App-1.2.3.dmg')
    await Bun.write(join(stub, 'verdict'), 'In Progress')
    expect((await run(['pack'])).code).toBe(1)
    await Bun.write(join(stub, 'verdict'), 'Accepted')
    expect((await ok(['pack'])).stdout).toBe(dmg)
    await ok(['pack'])
    expect(await calls('notarytool submit')).toHaveLength(2)
    expect((await log('hdiutil.log')).filter((line) => line === 'create')).toHaveLength(1)
    expect((await log('codesign.log')).at(-1)).toEndWith(dmg)
    expect(await signed()).toHaveLength(6)
    expect(await Bun.file(`${dmg}.ticket`).exists()).toBe(true)
  })

  test("zip with a Tauri update archive signed by the app's own CLI", async () => {
    const { ok, run, dir, log } = await released({ kind: 'zip', update: 'tauri' })
    const env = {
      TAURI_SIGNING_PRIVATE_KEY: 'tauri-secret',
      TAURI_CLI: join(root, 'bin/tauri-cli'),
    }
    expect((await run(['pack'], { TAURI_SIGNING_PRIVATE_KEY: 'tauri-secret' })).code).toBe(1)
    const { stdout } = await ok(['pack'], env)
    expect(stdout.split('\n').map((path) => path.slice(dir.length + 6))).toEqual([
      'Demo-App-1.2.3.zip',
      'Demo-App.app.tar.gz',
      'Demo-App.app.tar.gz.sig',
    ])
    expect(await log('tauri.log')).toEqual([
      'signer sign --app-version 1.2.3 key=tauri-secret password=[] env=[unset]',
    ])
    expect((await stat(join(dir, 'dist/Demo-App.app.tar.gz.sig'))).size).toBeGreaterThan(0)
  })

  test('refuses an update archive with ._ files', async () => {
    const { run, app } = await released({ kind: 'zip', update: 'tauri' })
    await Bun.write(join(app, 'Contents/._Info.plist'), 'fork')
    await rm(join(app, '.ticket'))
    await run(['sign'])
    await run(['notarize'])
    const { code, stderr } = await run(['pack'], {
      TAURI_SIGNING_PRIVATE_KEY: 'tauri-secret',
      TAURI_CLI: join(root, 'bin/tauri-cli'),
    })
    expect({ code, stderr }).toEqual({ code: 1, stderr: expect.stringContaining('holds ._ files') })
  })
})
