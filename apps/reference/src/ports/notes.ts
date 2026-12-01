/** Where notes are kept. */
export type Note = { readonly id: string; readonly body: string; readonly createdAt: Date }

export type NoteStore<Tx> = {
  insert(tx: Tx, note: Note): Promise<void>
  find(id: string): Promise<Note | undefined>
  /** Newest first, at most `limit`. */
  list(limit: number): Promise<readonly Note[]>
  /** Deletes every note created before `cutoff` and answers how many. */
  deleteCreatedBefore(cutoff: Date): Promise<number>
}
