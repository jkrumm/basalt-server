import * as Context from 'effect/Context'
import type { NotePorts } from '../app/notes.ts'

export class Notes extends Context.Service<Notes, NotePorts<any>>()('s8/Notes') {}
