import { expect, test } from 'bun:test'
import { drain, errorLine, type DrainPorts, type DrainStep } from '../src/app/drain.ts'

/** The deadline fires when the test says so. */
function fakePorts() {
  const lines: string[] = []
  const timer: { fire?: () => void; cancelled: boolean } = { cancelled: false }
  const ports: DrainPorts = {
    after(_ms, task) {
      timer.fire = task
      return () => {
        timer.cancelled = true
      }
    },
    log: (line) => lines.push(line),
  }
  return { ports, lines, timer }
}

const step = (name: string, ran: string[]): DrainStep => ({
  name,
  run: async () => ran.push(name),
})

test('runs the steps in order and ends 0', async () => {
  const { ports, timer } = fakePorts()
  const ran: string[] = []
  expect(await drain([step('listener', ran), step('database', ran)], ports)).toBe(0)
  expect(ran).toEqual(['listener', 'database'])
  expect(timer.cancelled).toBe(true)
})

test('a failing step does not skip the rest and ends 1', async () => {
  const { ports, lines } = fakePorts()
  const ran: string[] = []
  const broken: DrainStep = { name: 'listener', run: () => Promise.reject(new Error('boom')) }
  expect(await drain([broken, step('database', ran)], ports)).toBe(1)
  expect(ran).toEqual(['database'])
  expect(lines).toEqual(['drain: step "listener" failed: boom'])
})

test('the deadline names the stuck step and ends 1', async () => {
  const { ports, lines, timer } = fakePorts()
  const ran: string[] = []
  const stuck: DrainStep = { name: 'database', run: () => new Promise(() => {}) }
  const result = drain([step('listener', ran), stuck, step('never', ran)], ports, 20_000)
  await Bun.sleep(0)
  timer.fire?.()
  expect(await result).toBe(1)
  expect(ran).toEqual(['listener'])
  expect(lines).toEqual(['drain: stuck in step "database" after 20000 ms'])
})

test('an error is one line, and a query error shows its cause, not its parameters', () => {
  const cause = new Error('connection\nrefused')
  expect(errorLine(new Error('Failed query: insert\nparams: private text', { cause }))).toBe(
    'connection refused',
  )
  expect(errorLine('plain\ntext')).toBe('plain text')
})
