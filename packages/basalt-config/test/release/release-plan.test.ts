/**
 * The release rule against throwaway repos: which version is due, which fragments its notes hold and
 * when a real release is refused. The notes come from the real changie with this repo's config.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { git } from '../../src/release/git.ts'
import { parseFragment, releaseName } from '../../src/release/release-notes.ts'
import {
  levelOf,
  main,
  nextVersion,
  plan,
  report,
  type Plan,
} from '../../src/release/release-plan.ts'

const REPO = join(import.meta.dir, '../../../..')

// Each case runs git and changie, which takes seconds on a loaded host. A case that needs 30 s is hung, and a hung file
// must not hold the gate to the slot's limit: five runs of 300 s on 2026-12-03.
const TIMEOUT_MS = 30_000

let root = ''
let repos = 0

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'release-plan-test-'))
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function commit(repo: string, message: string, files: Record<string, string> = {}) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true })
    await Bun.write(join(repo, path), content)
  }
  git(repo, ['add', '-A'])
  git(repo, ['commit', '--allow-empty', '-qm', message])
}

async function newRepo(): Promise<string> {
  repos += 1
  const repo = join(root, String(repos))
  await mkdir(repo)
  git(repo, ['init', '-q', '-b', 'master'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  git(repo, ['config', 'user.name', 'test'])
  await commit(repo, 'chore: base', {
    '.changie.yaml': await Bun.file(join(REPO, '.changie.yaml')).text(),
    '.gitignore': 'node_modules\n',
    '.changes/unreleased/.gitkeep': '',
    'packages/basalt-config/package.json': '{ "name": "basalt-config" }',
    'packages/server/package.json': '{ "name": "basalt-server", "private": true }',
  })
  // The notes run the changie of the repo that releases.
  await symlink(join(REPO, 'node_modules'), join(repo, 'node_modules'))
  return repo
}

function fragment(name: string, body: string, project = 'basalt-config') {
  return {
    [`.changes/unreleased/${name}.yaml`]: `project: ${project}\nkind: Added\nbody: ${body}\ntime: 2026-01-01T00:00:00Z\n`,
  }
}

const LEAD = '.changes/unreleased/basalt-config.lead.md'

function due(result: Plan) {
  if (!result.due) throw new Error(`nothing due: ${result.why}`)
  return result
}

describe('the bump', () => {
  test('reads the conventional header and the breaking footer', () => {
    expect(levelOf('feat(config): a')).toBe('minor')
    expect(levelOf('fix: a')).toBe('patch')
    expect(levelOf('perf: a')).toBe('patch')
    expect(levelOf('Revert "feat: a"')).toBe('patch')
    expect(levelOf('refactor!: a')).toBe('major')
    expect(levelOf('fix: a\n\nBREAKING CHANGE: b')).toBe('major')
    expect(levelOf('chore: a')).toBeNull()
    expect(levelOf('docs: say feat: in passing')).toBeNull()
    expect(levelOf('a subject without a type')).toBeNull()
  })

  test('raises one part and clears the ones under it', () => {
    expect(nextVersion('1.9.3', 'major')).toBe('2.0.0')
    expect(nextVersion('1.9.3', 'minor')).toBe('1.10.0')
    expect(nextVersion('1.9.3', 'patch')).toBe('1.9.4')
  })

  test('a breaking change moves the minor while the major is 0', () => {
    expect(nextVersion('0.9.3', 'major')).toBe('0.10.0')
    expect(nextVersion('0.9.3', 'minor')).toBe('0.10.0')
    expect(nextVersion('0.9.3', 'patch')).toBe('0.9.4')
  })
})

describe('plan', () => {
  test(
    'a first release is 1.0.0 with the lead and the fragments of the package only',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'fix: first words', {
        'packages/basalt-config/index.ts': '1',
        ...fragment('one', 'The first sentence.'),
        ...fragment('other', 'Another package.', 'basalt-server'),
        [LEAD]: 'What the package is for.\n',
      })
      const result = due(plan(repo, 'basalt-config'))
      expect(result).toMatchObject({
        previous: null,
        version: '1.0.0',
        bump: 'first',
        refusal: null,
      })
      expect(result.notes).toMatch(
        /^## 1\.0\.0 - \d{4}-\d{2}-\d{2}\nWhat the package is for\.\n\n### Added\n/,
      )
      expect(releaseName(result.notes)).toBe('v1.0.0')
      expect(result.notes).toContain('* The first sentence.')
      expect(result.notes).not.toContain('Another package.')
      expect(report(result)).toContain(
        'previous: no tag yet\nnext:     1.0.0\nbump:     first release',
      )
      expect(git(repo, ['status', '--porcelain'])).toBe('')
    },
    TIMEOUT_MS,
  )

  test(
    'a commit that moves a toolPins entry is a patch whatever its type, and a chore that moves none is no release',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: first words', {
        'packages/basalt-config/index.ts': '1',
        ...fragment('one', 'The first sentence.'),
        [LEAD]: 'What the package is for.\n',
      })
      git(repo, ['tag', 'basalt-config@1.0.0'])
      await commit(repo, 'chore: tidy the package', { 'packages/basalt-config/index.ts': '2' })
      expect(plan(repo, 'basalt-config')).toMatchObject({ due: false })
      await commit(repo, 'chore: pin a tool', {
        'packages/basalt-config/package.json':
          '{ "name": "basalt-config", "toolPins": { "oxlint-tsgolint": "7.0.2009" } }',
        ...fragment('pin', 'basalt-config pins a tool.'),
      })
      const result = due(plan(repo, 'basalt-config'))
      expect(result).toMatchObject({
        previous: '1.0.0',
        version: '1.0.1',
        bump: 'patch',
        refusal: null,
      })
      expect(result.commits[0]).toContain('chore: pin a tool')
    },
    TIMEOUT_MS,
  )

  test(
    'a titled lead names the heading and the release, and stays out of the body',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: first words', {
        'packages/basalt-config/index.ts': '1',
        ...fragment('one', 'The first sentence.'),
        [LEAD]: '# A Title\n\nWhat the package is for.\n',
      })
      const result = due(plan(repo, 'basalt-config'))
      expect(result.notes).toMatch(
        /^## 1\.0\.0 - \d{4}-\d{2}-\d{2} — A Title\nWhat the package is for\.\n\n### Added\n/,
      )
      expect(result.notes).not.toContain('# A Title')
      expect(releaseName(result.notes)).toBe('v1.0.0 — A Title')
    },
    TIMEOUT_MS,
  )

  test(
    'a lead that is only a title adds no lead text',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: first words', {
        'packages/basalt-config/index.ts': '1',
        ...fragment('one', 'The first sentence.'),
        [LEAD]: '# A Title\n',
      })
      const result = due(plan(repo, 'basalt-config'))
      expect(result.notes).toMatch(/^## 1\.0\.0 - \d{4}-\d{2}-\d{2} — A Title\n\n### Added\n/)
      expect(result.notes).not.toContain('# A Title')
      expect(releaseName(result.notes)).toBe('v1.0.0 — A Title')
    },
    TIMEOUT_MS,
  )

  test(
    'a manifest that names firstVersion starts there, and one that does not is refused',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: first words', {
        'packages/basalt-config/package.json':
          '{ "name": "basalt-config", "firstVersion": "0.1.0" }',
        'packages/basalt-config/index.ts': '1',
        ...fragment('one', 'The first sentence.'),
        [LEAD]: 'What the package is for.\n',
      })
      expect(due(plan(repo, 'basalt-config'))).toMatchObject({
        previous: null,
        version: '0.1.0',
        bump: 'first',
        refusal: null,
      })

      await commit(repo, 'feat: not an exact version', {
        'packages/basalt-config/package.json': '{ "name": "basalt-config", "firstVersion": "0.1" }',
      })
      expect(() => plan(repo, 'basalt-config')).toThrow(
        'firstVersion must be an exact x.y.z version, not "0.1"',
      )
    },
    TIMEOUT_MS,
  )

  test(
    'a later release takes what was added since the tag, from the commits on its path',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: base', {
        'packages/basalt-config/index.ts': '1',
        ...fragment('old', 'Released already.'),
        [LEAD]: 'The old lead.\n',
      })
      git(repo, ['tag', 'basalt-config@1.0.0'])
      await commit(repo, 'feat!: elsewhere', { 'packages/server/index.ts': '1' })
      await commit(repo, 'fix: only a test', { 'packages/basalt-config/test/a.test.ts': '1' })
      expect(plan(repo, 'basalt-config')).toMatchObject({ due: false, previous: '1.0.0' })

      await commit(repo, 'fix: a bug', { 'packages/basalt-config/index.ts': '2' })
      expect(due(plan(repo, 'basalt-config'))).toMatchObject({
        version: '1.0.1',
        refusal: expect.stringContaining('no fragment'),
        notes: '',
      })

      await commit(repo, 'docs: note', fragment('new', 'A fixed thing.'))
      const patch = due(plan(repo, 'basalt-config'))
      expect(patch).toMatchObject({ version: '1.0.1', bump: 'patch', refusal: null })
      expect(patch.commits).toEqual([expect.stringContaining('fix: a bug')])
      expect(patch.notes).toContain('A fixed thing.')
      expect(patch.notes).not.toContain('Released already.')
      expect(patch.notes).not.toContain('The old lead.')
      expect(releaseName(patch.notes)).toBe('v1.0.1')

      await commit(repo, 'feat: more', { 'packages/basalt-config/index.ts': '3' })
      expect(due(plan(repo, 'basalt-config'))).toMatchObject({
        version: '1.1.0',
        refusal: expect.stringContaining('opens with a lead'),
      })
      await commit(repo, 'docs: lead', { [LEAD]: 'The new lead.\n' })
      const minor = due(plan(repo, 'basalt-config'))
      expect(minor).toMatchObject({ version: '1.1.0', refusal: null })
      expect(minor.notes).toContain('The new lead.')
    },
    TIMEOUT_MS,
  )

  test(
    'a breaking commit after a 0.x tag is due as the next minor',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: base', { 'packages/basalt-config/index.ts': '1' })
      git(repo, ['tag', 'basalt-config@0.3.1'])
      await commit(repo, 'feat!: drop a thing', {
        'packages/basalt-config/index.ts': '2',
        ...fragment('new', 'A thing is gone.'),
        [LEAD]: 'A lead.\n',
      })
      expect(due(plan(repo, 'basalt-config'))).toMatchObject({
        previous: '0.3.1',
        version: '0.4.0',
        refusal: null,
      })
    },
    TIMEOUT_MS,
  )

  test(
    "a commit on the package's own tests releases nothing, one on a test directory deeper in it does",
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: base', { 'packages/basalt-config/index.ts': '1' })
      git(repo, ['tag', 'basalt-config@1.0.0'])
      for (const path of ['tests/helper.ts', 'test/helper.ts', 'src/a.test.ts', 'src/a.test.tsx']) {
        await commit(repo, `fix: ${path}`, { [`packages/basalt-config/${path}`]: '1' })
      }
      expect(plan(repo, 'basalt-config')).toMatchObject({ due: false, previous: '1.0.0' })
      await commit(repo, 'fix: the template', {
        'packages/basalt-config/template/test/helper.ts': '1',
      })
      expect(due(plan(repo, 'basalt-config')).commits).toEqual([
        expect.stringContaining('fix: the template'),
      ])
    },
    TIMEOUT_MS,
  )

  test(
    'a body that holds U+0001 keeps its breaking footer, and an empty message shifts no other commit',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: base', { 'packages/basalt-config/index.ts': '1' })
      git(repo, ['tag', 'basalt-config@1.0.0'])
      await commit(repo, 'fix: a\n\nbefore \x01 after\n\nBREAKING CHANGE: b', {
        'packages/basalt-config/index.ts': '2',
      })
      await Bun.write(join(repo, 'packages/basalt-config/index.ts'), '3')
      git(repo, ['commit', '-qam', '', '--allow-empty-message'])
      const result = due(plan(repo, 'basalt-config'))
      expect(result).toMatchObject({ version: '2.0.0', bump: 'major' })
      expect(result.commits).toEqual([expect.stringMatching(/ fix: a$/)])
    },
    TIMEOUT_MS,
  )

  test(
    'a fragment that does not parse is named',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: base', {
        'packages/basalt-config/index.ts': '1',
        ...fragment('good', 'A sentence.'),
        ...fragment('broken', 'A search syntax: from and to'),
      })
      expect(() => plan(repo, 'basalt-config')).toThrow(
        '.changes/unreleased/broken.yaml is not valid YAML: ',
      )
      expect(parseFragment('good.yaml', 'body: x')).toEqual({ body: 'x' })
    },
    TIMEOUT_MS,
  )

  test(
    'a repo whose packages are not installed is told to install them',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: base', {
        'packages/basalt-config/index.ts': '1',
        ...fragment('one', 'A sentence.'),
      })
      await rm(join(repo, 'node_modules'))
      expect(() => plan(repo, 'basalt-config')).toThrow('run bun install first')
    },
    TIMEOUT_MS,
  )

  test(
    'a patch with a new lead is refused',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: base', { 'packages/basalt-config/index.ts': '1' })
      git(repo, ['tag', 'basalt-config@1.0.0'])
      await commit(repo, 'fix: a bug', {
        'packages/basalt-config/index.ts': '2',
        ...fragment('new', 'A fixed thing.'),
        [LEAD]: 'A lead.\n',
      })
      expect(due(plan(repo, 'basalt-config')).refusal).toContain('a patch has no lead')
    },
    TIMEOUT_MS,
  )

  test(
    'the highest tag wins by number, not by text',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: base', { 'packages/basalt-config/index.ts': '1' })
      git(repo, ['tag', 'basalt-config@1.2.0'])
      git(repo, ['tag', 'basalt-config@1.10.0'])
      git(repo, ['tag', 'basalt-config@2.0.0-rc.1'])
      expect(plan(repo, 'basalt-config')).toMatchObject({ due: false, previous: '1.10.0' })
    },
    TIMEOUT_MS,
  )

  test(
    'a private package and a package without a releasing commit have nothing due',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: server', { 'packages/server/index.ts': '1' })
      const server = plan(repo, 'basalt-server')
      expect(report(server)).toContain('no release is due: packages/server/package.json is private')
      expect(report(plan(repo, 'basalt-config'))).toContain('no release is due: no feat, fix')
      expect(() => plan(repo, 'basalt-other')).toThrow('basalt-config, basalt-server')
      expect(() => plan(repo, 'basalt-config', 'no-such-ref')).toThrow('rev-parse --verify')
    },
    TIMEOUT_MS,
  )
})

describe('the command', () => {
  test(
    'writes the notes only for the version that was confirmed',
    async () => {
      const repo = await newRepo()
      await commit(repo, 'feat: base', {
        'packages/basalt-config/index.ts': '1',
        ...fragment('one', 'A sentence.'),
        [LEAD]: 'A lead.\n',
      })
      const out = join(root, 'notes.md')
      const nameOut = join(root, 'name.txt')
      const log = spyOn(console, 'log').mockImplementation(() => {})
      const error = spyOn(console, 'error').mockImplementation(() => {})
      try {
        const args = [
          'basalt-config',
          '--sha',
          'HEAD',
          '--notes-out',
          out,
          '--name-out',
          nameOut,
          '--require',
        ]
        expect(main([...args, '1.0.1'], repo)).toBe(1)
        expect(await Bun.file(out).exists()).toBe(false)
        expect(await Bun.file(nameOut).exists()).toBe(false)
        expect(main([...args, '1.0.0'], repo)).toBe(0)
        expect(await Bun.file(out).text()).toContain('* A sentence.')
        expect((await Bun.file(nameOut).text()).trim()).toBe('v1.0.0')
        expect(main(['basalt-config', '--json'], repo)).toBe(0)
        expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ version: '1.0.0' })
        expect(main(['basalt-config'], repo)).toBe(0)
        expect(main([], repo)).toBe(2)
      } finally {
        log.mockRestore()
        error.mockRestore()
      }
    },
    TIMEOUT_MS,
  )
})
