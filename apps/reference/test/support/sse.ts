/** Reads an event stream frame by frame, as a client does. */
export function frames(body: ReadableStream<Uint8Array> | null) {
  if (!body) throw new Error('no body')
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffered = ''
  const next = async (): Promise<{ event: string | undefined; data: unknown } | undefined> => {
    const end = buffered.indexOf('\n\n')
    if (end >= 0) {
      const lines = buffered.slice(0, end).split('\n')
      buffered = buffered.slice(end + 2)
      const field = (name: string) =>
        lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2)
      const data = field('data')
      return { event: field('event'), data: data === undefined ? undefined : JSON.parse(data) }
    }
    const { value, done } = await reader.read()
    if (done) return undefined
    buffered += decoder.decode(value, { stream: true })
    return next()
  }
  return { next }
}
