// Minimal PostgREST client. Every request carries the *user's* access token, so the
// database evaluates the existing RLS policies as that user. The service_role key is
// never used or even configured here.

export interface Env {
  SUPABASE_URL: string
  SUPABASE_ANON_KEY: string
  APP_URL?: string
  MCP_UI_DOMAIN?: string
  CORS_ORIGINS?: string
  ALLOW_DEV_TOKEN?: string
  DEV_JWT?: string
}

export class SupabaseError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

async function call(env: Env, token: string, path: string, init: RequestInit = {}): Promise<unknown> {
  const res = await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(10_000),
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  })
  const text = await res.text()
  if (!res.ok) {
    let msg = text.slice(0, 300)
    try { msg = (JSON.parse(text) as { message?: string }).message ?? msg } catch { /* keep raw */ }
    throw new SupabaseError(res.status, msg)
  }
  return text ? JSON.parse(text) : null
}

export const select = <T>(env: Env, token: string, table: string, query: string) =>
  call(env, token, `/rest/v1/${table}?${query}`) as Promise<T[]>

export const rpc = <T>(env: Env, token: string, fn: string, args: Record<string, unknown> = {}) =>
  call(env, token, `/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) }) as Promise<T>

/** `sub` of a JWT. Unverified on purpose — it is only used as KDF input and PostgREST verifies the token. */
export function jwtSub(token: string): string | null {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return (JSON.parse(atob(payload)) as { sub?: string }).sub ?? null
  } catch {
    return null
  }
}
