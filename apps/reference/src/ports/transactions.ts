/** One unit of work: what `work` writes through `tx` commits together, and nothing of it when it throws. */
export type Transactions<Tx> = {
  run<T>(work: (tx: Tx) => Promise<T>): Promise<T>
}
