import type { User } from '@supabase/supabase-js'

/**
 * Whether two auth users are the same as far as the app can tell. supabase-js re-announces
 * SIGNED_IN with a brand-new user object every time the tab returns to the foreground and on each
 * token refresh; treating that as a new user reset the wallet and re-downloaded everything.
 * `updated_at` / `last_sign_in_at` move on such refreshes and are deliberately ignored.
 */
export function sameAuthUser(a: User | null, b: User | null): boolean {
  if (a === b) return true
  if (!a || !b || a.id !== b.id) return false
  const pick = (u: User) => JSON.stringify([
    u.email, u.phone, u.new_email, u.is_anonymous, u.email_confirmed_at,
    u.user_metadata, u.app_metadata, (u.identities ?? []).map(i => i.id),
  ])
  return pick(a) === pick(b)
}
