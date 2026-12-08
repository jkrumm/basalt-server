// oxfmt has no `extends`: the shared keys are spread here (docs/spikes/s3.md).
import base from './packages/basalt-config/oxfmt.json' with { type: 'json' }

export default {
  ...base,
  ignorePatterns: [
    '**/*.md',
    '.changes/**',
    'apps/reference/openapi.json',
    'bun.lock',
    'coverage/**',
    '.claude/**',
    'docs/spikes/**',
    'packages/server/src/test-kit/node.mjs',
  ],
}
