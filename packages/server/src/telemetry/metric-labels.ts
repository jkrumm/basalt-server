/**
 * In a module of its own, without imports: the test kit needs the type too, and a type import of `index.ts` makes a
 * consumer's compiler read the OTLP exporters, optional peers a server that only tests need not install.
 */

/** The attribute keys each instrument keeps, by instrument name. */
export type MetricLabels = Readonly<Record<string, readonly string[]>>
