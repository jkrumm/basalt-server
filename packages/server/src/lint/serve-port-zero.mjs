// An oxlint JS plugin: the `basalt-server/serve-port-zero` rule of the backend lint preset.
// The plugin is not named `basalt`: basalt-ui's plugin has that name, and oxlint refuses a second registration in a
// repo that lints both.
// A Bun.serve on port 0 with no hostname binds every interface, so another process can answer a client that connects
// to 127.0.0.1 on the same ephemeral port. A test names its loopback address.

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

export default {
  meta: { name: 'basalt-server' },
  rules: { 'serve-port-zero': servePortZero },
}
