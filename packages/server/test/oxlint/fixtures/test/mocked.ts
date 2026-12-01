import { mock } from 'bun:test'

void mock.module('./gateway', () => ({}))
