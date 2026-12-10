// What to tell a person when a request did not work, in plain words and with what to do next (#782).
// One home for the sentences, so the interceptor and the route guards say the same thing.

export const SERVER_NOT_ANSWERING = "The server isn't answering. Your click didn't go through; try again in a moment."
export const SIGN_IN_EXPIRED = 'Your sign-in has expired. Sign in again.'
export const PAGE_DID_NOT_OPEN = "That page didn't open. Reload the page and try again."

// How long an ordinary read may take before it counts as not answering. Reads only: a backup
// download, an upload or a sync legitimately runs long, and cutting those off would break them.
export const READ_TIMEOUT_MS = 20000

export type FailureKind = 'not-answering' | 'server-error' | 'none'

// Which failures deserve an app-wide message. 4xx answers are the caller's to explain (a bad form
// field, a refused demo action); status 0 is the browser saying no answer came at all.
export function classifyFailure(status: number): FailureKind {
  if (status === 0 || status === 502 || status === 503 || status === 504) return 'not-answering'
  if (status >= 500) return 'server-error'
  return 'none'
}

export function serverErrorMessage(url: string): string {
  let path = url
  try {
    path = new URL(url, 'http://localhost').pathname
  } catch {
    // keep the raw string
  }
  return `Something went wrong on the server. The request that failed: ${path}`
}
