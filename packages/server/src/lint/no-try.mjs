// An oxlint JS plugin: `basalt-server-effect/no-try-statement`. oxlint has no native `no-restricted-syntax`, and
// ESLint's rule as a JS plugin needs the whole `eslint` package for one node type.
// A try in a service catches what belongs in the error channel: a failure the caller cannot see and a defect that
// loses its cause. Effect.try, Effect.tryPromise or a tagged error say what can fail.

const noTryStatement = {
  meta: {
    type: 'problem',
    messages: {
      noTry:
        'No try in a service: the failure belongs in the error channel. Use Effect.try, Effect.tryPromise or a tagged error.',
    },
  },
  create(context) {
    return {
      TryStatement(node) {
        context.report({ node, messageId: 'noTry' })
      },
    }
  },
}

export default {
  meta: { name: 'basalt-server-effect' },
  rules: { 'no-try-statement': noTryStatement },
}
