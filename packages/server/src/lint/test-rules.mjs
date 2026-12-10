// An oxlint JS plugin: the `basalt-server/*` test-file rules of the backend lint preset.
// The plugin is not named `basalt`: basalt-ui's plugin has that name, and oxlint refuses a second registration in a
// repo that lints both.

// serve-port-zero: a Bun.serve on port 0 with no hostname binds every interface, so another process can answer a client
// that connects to 127.0.0.1 on the same ephemeral port. A test names its loopback address.

const keyName = (property) => property.key.name ?? property.key.value

const propertyNamed = (options, name) =>
  options.properties.find(
    (property) => property.type === 'Property' && !property.computed && keyName(property) === name,
  )

const isBunServe = (node) =>
  node.callee.type === 'MemberExpression' &&
  node.callee.object.type === 'Identifier' &&
  node.callee.object.name === 'Bun' &&
  node.callee.property.name === 'serve'

const isPortZero = (property) => property?.value.type === 'Literal' && property.value.value === 0

const servePortZero = {
  meta: {
    type: 'problem',
    messages: {
      noHostname:
        "Bun.serve on port 0 needs a hostname: without one another process can answer on the port. Set hostname: '127.0.0.1'.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!isBunServe(node)) return
        const [options] = node.arguments
        if (options?.type !== 'ObjectExpression') return
        if (!isPortZero(propertyNamed(options, 'port'))) return
        if (propertyNamed(options, 'hostname') !== undefined) return
        context.report({ node, messageId: 'noHostname' })
      },
    }
  },
}

// await-matcher: bun-types declares `rejects` and `resolves` as `Matchers<unknown>` whose matchers return void, so
// typescript/no-floating-promises sees no promise in an assertion nobody awaits.

const isExpectCall = (node) =>
  node.type === 'CallExpression' &&
  node.callee.type === 'Identifier' &&
  node.callee.name === 'expect'

/** `expect(x).rejects.toThrow()`, with or without `.not` on either side of `rejects`. */
const isAsyncAssertion = (node) => {
  let link = node.callee
  let isAsync = false
  while (link.type === 'MemberExpression') {
    const { name } = link.property
    isAsync ||= name === 'rejects' || name === 'resolves'
    link = link.object
  }
  return isAsync && isExpectCall(link)
}

// `void` is flagged too. Another way to drop the value (`ok && expect(…)`) is already no-unused-expressions.
const isDiscarded = ({ parent }) =>
  parent.type === 'ExpressionStatement' ||
  (parent.type === 'UnaryExpression' && parent.operator === 'void')

const awaitMatcher = {
  meta: {
    type: 'problem',
    messages: {
      unawaited:
        'Await or return this .resolves/.rejects assertion. bun types its matcher as void, so no-floating-promises cannot see it.',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (isAsyncAssertion(node) && isDiscarded(node)) {
          context.report({ node, messageId: 'unawaited' })
        }
      },
    }
  },
}

export default {
  meta: { name: 'basalt-server' },
  rules: { 'await-matcher': awaitMatcher, 'serve-port-zero': servePortZero },
}
