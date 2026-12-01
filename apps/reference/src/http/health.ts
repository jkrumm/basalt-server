import { Elysia } from 'elysia'
import type { Health } from '../app/health.ts'

export function healthRoutes(health: Health) {
  return new Elysia().get('/health', ({ status }) => {
    const report = health.report()
    return report.status === 'draining' ? status(503, report) : status(200, report)
  })
}
