export function pick(value: unknown): unknown {
  var port = process.env['PORT']
  console.log(port)
  const outer = 1
  return value == '1' ? () => { const outer = 2; return outer } : outer
}
