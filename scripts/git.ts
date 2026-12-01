/** git, read only: every release input comes from a commit, never from the working tree. */
export function git(repo: string, args: string[]): string {
  const done = Bun.spawnSync(['git', '-C', repo, ...args], { stderr: 'pipe' })
  if (done.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} exited ${done.exitCode}: ${done.stderr.toString().trim()}`,
    )
  }
  return done.stdout.toString()
}

export function lines(text: string): string[] {
  return text.split('\n').filter(Boolean)
}
