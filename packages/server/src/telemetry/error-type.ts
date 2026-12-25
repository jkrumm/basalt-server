/** The value of `error.type` for a thrown value, never its message. It imports nothing, so every entry may use it. */

/** The error's name; its class name where the name says only "Error", as a subclass that sets none does. */
export const errorType = (error: unknown) => {
  if (!(error instanceof Error)) return '_OTHER'
  return error.name === 'Error' ? error.constructor.name || error.name : error.name
}
