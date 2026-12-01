import { cors } from '@elysia/cors'
import { Elysia } from 'elysia'

export const route = new Elysia().use(cors())
