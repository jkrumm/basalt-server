import { cors } from '@elysiajs/cors'
import { trace } from '@opentelemetry/api'
import { Elysia } from 'elysia'

export const parts = [cors, trace, Elysia]

console.log('used')
