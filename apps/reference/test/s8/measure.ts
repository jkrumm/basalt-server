/** Boot time and resident memory of the two entries, alternating, on one test database. */
import { freePort, startTestDatabase } from 'basalt-server/test'
import { fileURLToPath } from 'node:url'

const RUNS = Number(process.argv[2] ?? 30)
const entries = {
  main: fileURLToPath(new URL('../../src/index.ts', import.meta.url)),
  effect: fileURLToPath(new URL('../../src/s8/index.ts', import.meta.url)),
}
type Name = keyof typeof entries
const database = await startTestDatabase()

async function boot(name: Name) {
  const port = await freePort()
  const began = performance.now()
  const child = Bun.spawn([process.execPath, entries[name]], {
    env: {
      PORT: String(port),
      DATABASE_URL: database.url,
      API_TOKENS: `ci:${'a'.repeat(32)}`,
      GIT_SHA: 's8',
    },
    stdout: 'pipe',
    stderr: 'inherit',
  })
  let seen = ''
  const decoder = new TextDecoder()
  const reader = child.stdout.getReader()
  while (!seen.includes('listening on')) {
    const { value, done } = await reader.read()
    if (done) throw new Error(`${name} ended before it listened`)
    seen += decoder.decode(value, { stream: true })
  }
  const ms = performance.now() - began
  await fetch(`http://127.0.0.1:${port}/health`)
  await Bun.sleep(1000)
  const rss = Number(Bun.spawnSync(['ps', '-o', 'rss=', '-p', String(child.pid)]).stdout.toString())
  child.kill('SIGTERM')
  await child.exited
  return { ms, mib: rss / 1024 }
}

const results: Record<Name, { ms: number; mib: number }[]> = { main: [], effect: [] }
try {
  // The first boot migrates and installs the job tables: not counted.
  await boot('main')
  for (let index = 0; index < RUNS; index += 1) {
    const order: Name[] = index % 2 ? ['main', 'effect'] : ['effect', 'main']
    for (const name of order) results[name].push(await boot(name))
  }
} finally {
  await database.stop()
}

const at = (values: number[], q: number) =>
  values.toSorted((a, b) => a - b)[Math.floor(q * (values.length - 1))]!.toFixed(1)
const paired = results.effect.map((r, index) => r.ms - results.main[index]!.ms)
console.log(
  `paired effect - main, boot ms: median ${at(paired, 0.5)} p25 ${at(paired, 0.25)} p75 ${at(paired, 0.75)}`,
)
for (const name of ['main', 'effect'] as const) {
  const ms = results[name].map((r) => r.ms)
  const mib = results[name].map((r) => r.mib)
  console.log(
    `${name}: n=${RUNS} boot ms median ${at(ms, 0.5)} p90 ${at(ms, 0.9)} min ${at(ms, 0)}; RSS MiB median ${at(mib, 0.5)} p90 ${at(mib, 0.9)}`,
  )
}
