/**
 * The rules of `basalt-changed`: what a part reads, and which earlier run of a workflow proves a commit. Pure but for
 * the calls a caller passes in.
 */

export interface Part {
  /** the paths the part reads; absent means every path */
  reads?: string[]
  /** paths taken out of `reads`; a leading `!` puts one back, and the last pattern that matches wins */
  ignore?: string[]
  /** the workflow job that proves the part; its own name by default */
  job?: string
}

export interface Config {
  always: string[]
  /** a part is the reason it is unusable when its entry is not valid */
  parts: Map<string, Part | string>
}

export type Matcher = (path: string) => boolean

const POSIX: Record<string, string> = {
  alnum: 'A-Za-z0-9',
  alpha: 'A-Za-z',
  blank: ' \\t',
  digit: '0-9',
  lower: 'a-z',
  space: '\\s',
  upper: 'A-Z',
  word: 'A-Za-z0-9_',
  xdigit: 'A-Fa-f0-9',
}

const literal = (char: string): string => (/[\^$\\.*+?()[\]{}|/]/.test(char) ? `\\${char}` : char)

/** The character class that opens at `start`, or null when no `]` closes it: the `[` is then a literal. */
function bracket(pattern: string, start: number): { source: string; end: number } | null {
  let at = start + 1
  const negated = pattern[at] === '!' || pattern[at] === '^'
  if (negated) at++
  let body = ''
  for (const first = at; at < pattern.length; at++) {
    const char = pattern[at] as string
    if (char === ']' && at > first) return { source: `[${negated ? '^' : ''}${body}]`, end: at }
    const posix = /^\[:([a-z]+):\]/.exec(pattern.slice(at))
    if (posix) {
      const named = POSIX[posix[1] as string]
      if (named === undefined) throw new Error(`unknown character class in ${pattern}`)
      body += named
      at += posix[0].length - 1
    } else if (char === '\\' && at + 1 < pattern.length) body += literal(pattern[++at] as string)
    else body += char === '-' ? char : literal(char)
  }
  return null
}

/**
 * A pattern as bash's `[[ $path == $pattern ]]` reads it: `*` crosses slashes, `?` is one character, `[...]` is a
 * class. A trailing `/` is a directory's prefix.
 */
export function toRegExp(pattern: string): RegExp {
  const glob = pattern.endsWith('/') ? `${pattern}*` : pattern
  let source = ''
  for (let at = 0; at < glob.length; at++) {
    const char = glob[at] as string
    const group = char === '[' ? bracket(glob, at) : null
    if (group) {
      source += group.source
      at = group.end
    } else if (char === '*') source += '[\\s\\S]*'
    else if (char === '?') source += '[\\s\\S]'
    else if (char === '\\' && at + 1 < glob.length) source += literal(glob[++at] as string)
    else source += literal(char)
  }
  return new RegExp(`^${source}$`, 'u')
}

/** Whether a change of a path counts for a part. `always` wins over the part's `ignore`. */
export function matcher(part: Part, always: string[]): Matcher {
  const every = always.map(toRegExp)
  const reads = part.reads?.map(toRegExp)
  const ignore = (part.ignore ?? []).map((pattern) => {
    const back = pattern.startsWith('!')
    return { back, match: toRegExp(back ? pattern.slice(1) : pattern) }
  })
  return (path) => {
    if (every.some((match) => match.test(path))) return true
    if (reads && !reads.some((match) => match.test(path))) return false
    const last = ignore.findLast(({ match }) => match.test(path))
    return !last || last.back
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string' && item !== '')

function parsePart(value: unknown): Part | string {
  if (!record(value)) return 'not an object'
  const { reads, ignore, job, ...rest } = value
  const unknown = Object.keys(rest)
  if (unknown.length > 0) return `unknown key ${unknown.join(', ')}`
  if (reads !== undefined && !strings(reads)) return 'reads is not a list of patterns'
  if (ignore !== undefined && !strings(ignore)) return 'ignore is not a list of patterns'
  if (job !== undefined && (typeof job !== 'string' || job === '')) return 'job is not a name'
  const part: Part = {}
  if (reads) part.reads = reads
  if (ignore) part.ignore = ignore
  if (job) part.job = job
  try {
    matcher(part, [])
  } catch (error) {
    return String(error)
  }
  return part
}

/** Throws where no part can be named; a bad part is kept with its reason, so that it is selected. */
export function parseConfig(text: string): Config {
  const value: unknown = JSON.parse(text)
  if (!record(value) || !record(value['parts'])) throw new Error('no "parts" object')
  const { always = [], parts, $schema: _schema, ...rest } = value
  const names = Object.keys(parts)
  // a part's name is a key of $GITHUB_OUTPUT
  const bad = names.find((name) => !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name))
  if (bad !== undefined) throw new Error(`not a part name: ${JSON.stringify(bad)}`)
  if (names.length === 0) throw new Error('no parts')
  // a config that cannot be trusted as a whole makes every part unusable
  let fault: string | null = null
  if (Object.keys(rest).length > 0) fault = `unknown key ${Object.keys(rest).join(', ')}`
  else if (!strings(always)) fault = 'always is not a list of patterns'
  else
    try {
      always.map(toRegExp)
    } catch (error) {
      fault = String(error)
    }
  return {
    always: fault === null ? (always as string[]) : [],
    parts: new Map(
      names.map((name) => [name, fault ?? parsePart((parts as Record<string, unknown>)[name])]),
    ),
  }
}

export interface Run {
  id: number
  status: string
  event: string
  head_sha: string
  head_commit: { tree_id: string } | null
  head_repository: { full_name: string } | null
}

export interface Job {
  name: string
  conclusion: string | null
}

export interface Proof {
  /** the run's head, or the ancestor of HEAD that has the run's tree */
  sha: string
  /** whether the proven commit's tree is HEAD's: nothing to diff */
  sameTree: boolean
}

export interface ProofPorts {
  repository: string
  headTree: string
  /** push and pull_request runs of the workflow, newest first */
  runs: Run[]
  jobsOf(runId: number): Promise<Job[]>
  isAncestor(sha: string): boolean
  /** the newest ancestor of HEAD that has this tree */
  ancestorWithTree(tree: string): string | undefined
}

/** Job lookups per part: GitHub's token allows 1000 requests an hour. */
const LOOKUPS = 30

/** A plain job by its name; a matrix job by all of its `name (…)` jobs, once the run has ended. Skipped is no success. */
function succeeded(run: Run, jobs: Job[], name: string): boolean {
  const plain = jobs.filter((job) => job.name === name)
  const matrix = jobs.filter((job) => job.name.startsWith(`${name} (`))
  const own = [...plain, ...matrix]
  if (own.length === 0 || (matrix.length > 0 && run.status !== 'completed')) return false
  return own.every((job) => job.conclusion === 'success')
}

/**
 * The commit that the newest of this repository's own successful runs of the job proves: one with HEAD's tree, an
 * ancestor of HEAD, or an ancestor's tree. The tree comes from the run itself: after a rebase merge the run's commit
 * may be absent from the checkout, and then the ancestor with its tree stands for it.
 */
export async function findProof(job: string, ports: ProofPorts): Promise<Proof | null> {
  let lookups = 0
  for (const run of ports.runs) {
    if (run.event !== 'push' && run.event !== 'pull_request') continue
    // a fork's run is its author's claim, not ours
    if (run.head_repository?.full_name !== ports.repository) continue
    const tree = run.head_commit?.tree_id
    const sameTree = tree === ports.headTree
    const sha =
      sameTree || ports.isAncestor(run.head_sha)
        ? run.head_sha
        : tree && ports.ancestorWithTree(tree)
    if (!sha) continue
    if (++lookups > LOOKUPS) return null
    if (succeeded(run, await ports.jobsOf(run.id), job)) return { sha, sameTree }
  }
  return null
}
