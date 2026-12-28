import { describe, expect, it, vi } from 'vitest'
import type { User } from '@supabase/supabase-js'
import { isNetworkError, requestTimeoutMs, withTimeout } from '../net'
import { sameAuthUser } from '../sameAuthUser'

describe('isNetworkError', () => {
  it('retries lost connections and an overloaded database, never a rejection', () => {
    expect(isNetworkError({ message: 'AbortError: signal is aborted' })).toBe(true)
    expect(isNetworkError({ message: 'TypeError: Load failed' })).toBe(true)
    expect(isNetworkError({ message: 'Query timeout after 12000ms' })).toBe(true)
    expect(isNetworkError({ message: 'canceling statement due to statement timeout', code: '57014' })).toBe(true)
    expect(isNetworkError({ message: 'Timed out acquiring connection from connection pool.', code: 'PGRST003' })).toBe(true)
    expect(isNetworkError({ message: 'duplicate key', code: '23505' })).toBe(false)
    expect(isNetworkError({ message: 'new row violates row-level security', code: '42501' })).toBe(false)
    expect(isNetworkError(null)).toBe(false)
  })
})

describe('requestTimeoutMs', () => {
  it('bounds database and auth calls but not uploads or AI functions', () => {
    expect(requestTimeoutMs('https://x.supabase.co/rest/v1/stores')).toBe(15_000)
    expect(requestTimeoutMs('https://x.supabase.co/rest/v1/vouchers', 'POST')).toBe(20_000)
    expect(requestTimeoutMs('https://x.supabase.co/auth/v1/token')).toBe(10_000)
    expect(requestTimeoutMs('https://x.supabase.co/functions/v1/analyze-voucher', 'POST')).toBeNull()
    expect(requestTimeoutMs('https://x.supabase.co/storage/v1/object/a.jpg', 'POST')).toBeNull()
  })
})

describe('withTimeout', () => {
  it('rejects a promise that never settles', async () => {
    vi.useFakeTimers()
    const p = withTimeout(new Promise(() => {}), 100)
    const check = expect(p).rejects.toThrow('timeout')
    await vi.advanceTimersByTimeAsync(100)
    await check
    vi.useRealTimers()
  })
})

describe('sameAuthUser', () => {
  const base = { id: 'u1', email: 'a@b.c', user_metadata: { name: 'x' }, app_metadata: {}, updated_at: '1' } as unknown as User
  it('ignores token-refresh noise but notices real changes', () => {
    expect(sameAuthUser(base, { ...base, updated_at: '2', last_sign_in_at: '3' } as User)).toBe(true)
    expect(sameAuthUser(base, { ...base, id: 'u2' } as User)).toBe(false)
    expect(sameAuthUser(base, { ...base, email: 'n@b.c' } as User)).toBe(false)
    expect(sameAuthUser(base, null)).toBe(false)
  })
})
