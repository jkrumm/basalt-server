// Reports the `settings` a JS rule receives, to show what survives `extends`.
export default {
  meta: { name: 'probe' },
  rules: {
    settings: {
      create(context) {
        return {
          Program(node) {
            context.report({ node, message: `settings keys=[${Object.keys(context.settings).join(',')}]` })
          },
        }
      },
    },
  },
}
