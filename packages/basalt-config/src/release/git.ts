/** The longest one git call may take: a run that needs more is a hung host, and a release script that waits is no release. */
const GIT_TIMEOUT_MS = 20_000

/** The first call that hung, `null` while none did. */
let hung: string | null = null

/** Forgets a hung call; for the test of the guard itself, which shares this module with the others. */
export function forgetHung(): void {
  hung = null
}

type Run = { code: number | null; stdout: string; stderr: string }

/** One git call, killed after `timeoutMs`; a call past it, and every call after it, throws without a result. */
function run(repo: string, args: string[], timeoutMs: number, input?: string): Run {
  if (hung !== null) throw new Error(`git not run, an earlier call hung: ${hung}`)
  const done = Bun.spawnSync(['git', '-C', repo, ...args], {
    stdin: input === undefined ? 'ignore' : Buffer.from(input),
    stderr: 'pipe',
    timeout: timeoutMs,
    // The PATH of the moment: a spawn without `env` looks `git` up on the PATH Bun started with.
    env: process.env,
  })
  if (done.exitedDueToTimeout) {
    hung = `git ${args.join(' ')} took more than ${timeoutMs} ms`
    throw new Error(hung)
  }
  return {
    code: done.exitCode,
    stdout: done.stdout.toString(),
    stderr: done.stderr.toString().trim(),
  }
}

/**
 * git, read only: every release input comes from a commit, never from the working tree. A call past
 * `timeoutMs` is killed and throws, and every call after it throws at once: on a host where one git hangs the
 * next ones do, and each would hold a run for its full time (five gate runs of 300 s on 2026-12-03).
 * `input` is the call's stdin.
 */
export function git(
  repo: string,
  args: string[],
  timeoutMs = GIT_TIMEOUT_MS,
  input?: string,
): string {
  const done = run(repo, args, timeoutMs, input)
  if (done.code !== 0) {
    throw new Error(`git ${args.join(' ')} exited ${done.code}: ${done.stderr}`)
  }
  return done.stdout
}

/** Like `git`, with the same limit, but a call that exits non-zero reads as null. */
export function gitOrNull(repo: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): string | null {
  const done = run(repo, args, timeoutMs)
  return done.code === 0 ? done.stdout : null
}

export function lines(text: string): string[] {
  return text.split('\n').filter(Boolean)
}
