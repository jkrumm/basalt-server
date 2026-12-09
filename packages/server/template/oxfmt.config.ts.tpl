// oxfmt has no `extends`: the shared keys are spread here.
import base from 'basalt-config/oxfmt.json' with { type: 'json' }

export default {
  ...base,
  ignorePatterns: ['**/*.md', 'bun.lock', 'coverage/**'],
}
