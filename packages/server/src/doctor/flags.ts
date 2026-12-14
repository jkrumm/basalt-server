/**
 * The strict flags a server declares in `basaltServer.strict` of its `package.json`, in the order of adoption.
 * `true` is every flag here: a flag added in a minor release is opt-in by name and joins `true` at the next major.
 * Each is described in `FLAGS.md`, and a test holds the two equal.
 */
export type Flag = {
  id: string
  /** Where doctor proves it: the tsconfig chain, the lint config chain, or the Effect lint over the layout. */
  kind: 'tsconfig' | 'oxlint' | 'effect'
  /** The compiler option, the lint rule, or for `effect` the dependency. */
  key: string
}

export const FLAGS: readonly Flag[] = [
  { id: 'exactOptionalPropertyTypes', kind: 'tsconfig', key: 'exactOptionalPropertyTypes' },
  {
    id: 'noPropertyAccessFromIndexSignature',
    kind: 'tsconfig',
    key: 'noPropertyAccessFromIndexSignature',
  },
  { id: 'no-base-to-string', kind: 'oxlint', key: 'typescript/no-base-to-string' },
  { id: 'effect', kind: 'effect', key: 'effect' },
  { id: 'no-unsafe-type-assertion', kind: 'oxlint', key: 'typescript/no-unsafe-type-assertion' },
]
