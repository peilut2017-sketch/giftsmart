/** Network helpers: bounded waits, and telling "the connection failed" from "the server said no". */

/** Rejects when `thenable` has not settled within `ms`. */
export function withTimeout<T>(thenable: PromiseLike<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Query timeout after ${ms}ms`)), ms)
  })
  return Promise.race([Promise.resolve(thenable), timeout]).finally(() => clearTimeout(timer))
}

/**
 * Codes that mean "not right now", not "no": Postgres connection, resource, shutdown and statement
 * timeout errors (an overloaded database), PostgREST failing to reach it, and an access token that
 * expired on the way.
 */
const TRANSIENT_CODE = /^(08|53|57|40001$|40P01$|55P03$|PGRST00\d$|PGRST30[13]$|5\d\d$|408$|429$)/

/**
 * True when a Supabase error means the request never got an answer (timeout, abort, lost
 * connection) or the server was briefly unable to give one, so trying again makes sense. Any other
 * Postgres / PostgREST rejection carries a `code` and is final.
 */
export function isNetworkError(error: { message?: string; code?: string } | null | undefined): boolean {
  if (!error) return false
  if (error.code) return TRANSIENT_CODE.test(error.code)
  return /timeout|timed out|abort|failed to fetch|load failed|network|fetch failed|upstream|connection|gateway|unavailable|overloaded|too many requests/i.test(error.message ?? '')
}

/** How long a request to `url` may take, or null for no limit (file uploads, AI functions). */
export function requestTimeoutMs(url: string, method = 'GET'): number | null {
  if (url.includes('/auth/v1/')) return 10_000
  if (url.includes('/rest/v1/')) return /^(GET|HEAD)$/i.test(method) ? 15_000 : 20_000
  return null
}

/**
 * `fetch` with a deadline. A phone that comes back from the background can hold a socket that
 * never answers; supabase-js awaits its token refresh inside the auth lock, so ONE such request
 * used to hang every query after it, for good.
 */
export const fetchWithDeadline: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const ms = requestTimeoutMs(url, init?.method ?? (input instanceof Request ? input.method : 'GET'))
  if (ms === null) return fetch(input, init)
  const controller = new AbortController()
  const outer = init?.signal
  const forward = () => controller.abort(outer?.reason)
  if (outer?.aborted) forward()
  else outer?.addEventListener('abort', forward, { once: true })
  const timer = setTimeout(() => controller.abort(new DOMException(`Request timeout after ${ms}ms`, 'AbortError')), ms)
  try {
    // The deadline stays armed after the headers arrive, so a body that stalls half-way is cut
    // off too. Aborting a response that was already read does nothing.
    return await fetch(input, { ...init, signal: controller.signal })
  } catch (err) {
    clearTimeout(timer)
    throw err
  }
}
