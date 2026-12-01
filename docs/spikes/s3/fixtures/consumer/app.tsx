import { useState } from 'react'

export function Swatch({ on }: { on: boolean }) {
  if (on) {
    const [count] = useState(0)
    return <span>{count}</span>
  }
  var color = '#ff0000'
  return <div className="bg-red-500" style={{ fontSize: 13 }}>{color == 'x' ? 'a' : 'b'}</div>
}
