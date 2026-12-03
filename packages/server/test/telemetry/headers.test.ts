import { expect, test } from 'bun:test'

import { parseOtlpHeaders } from '../../src/telemetry/index.ts'

test.each([
  [undefined, {}],
  ['', {}],
  [' , ,', {}],
  ['x-key=example', { 'x-key': 'example' }],
  [' x-team = example ,, x-b=2,', { 'x-team': 'example', 'x-b': '2' }],
  ['authorization=Bearer%20a=b', { authorization: 'Bearer a=b' }],
  ['x-empty=', { 'x-empty': '' }],
  ['x=1,x=2', { x: '2' }],
])('parses %p', (value, expected) => {
  expect(parseOtlpHeaders(value)).toEqual(expected)
})

test.each([
  ['x-team=example,secret', 'entry 2: expected name=value'],
  ['=secret', 'entry 1: expected name=value'],
  ['x=secret%', 'entry 1: the value is not percent-encoded'],
])('refuses %p without quoting a value', (value, message) => {
  expect(() => parseOtlpHeaders(value)).toThrow(new Error(message))
})
