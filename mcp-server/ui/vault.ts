// E2EE vault unlock + decrypt, entirely inside the iframe (WebCrypto).
//
// The crypto primitives are imported from the website's own src/lib/e2ee.ts (a pure
// module with no imports), so the wire format cannot drift from the site. The unlock
// ladder mirrors src/lib/vaultBundle.ts, minus passkey/device doors (not usable from a
// sandboxed iframe on another origin). Nothing here ever logs or returns key material,
// passwords or recovery phrases; the unwrapped master key is a NON-extractable CryptoKey.

import {
  decryptField,
  deriveKek,
  deriveRecoveryWrapKey,
  deriveVaultKey,
  isEncryptedField,
  KEK_ITERATIONS,
  recoveryPhraseToBytes,
  saltFromB64,
} from '../../src/lib/e2ee'

/** Same constant as VERIFY_PLAINTEXT in src/lib/vaultBundle.ts. */
export const VERIFY_PLAINTEXT = 'GiftSmart-E2EE-OK'

export interface BundleWrap {
  method: string
  slot_id: string
  wrapped_mk: string
  kdf: { v?: number; alg?: string; iter?: number; salt?: string }
}

export interface VaultBundle {
  has_vault: boolean
  user_id: string | null
  vault_check?: string
  vault_salt?: string | null
  vault_version?: number
  doors?: { password: boolean; recovery: boolean; prf: boolean; device: boolean }
  wraps?: BundleWrap[]
}

export type UnlockResult =
  | { ok: true; key: CryptoKey }
  | { ok: false; reason: 'format' | 'wrong' | 'unavailable' }

const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0))

/**
 * Forgiving recovery-phrase input: pasted text may carry spaces, newlines, any kind of
 * dash, bidi marks (copied out of RTL text) or lower case. The result is the canonical
 * 24 characters; anything else is reported as a format error by the caller.
 */
export function normalizeRecoveryPhrase(input: string): string {
  return input
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '') // zero-width + bidi marks
    .replace(/[\u2010-\u2015\u2212\u05be]/g, '-') // en/em dash, minus, Hebrew maqaf
    .replace(/[\s-]/g, '')
    .toUpperCase()
}

async function unwrap(wrappedB64: string, material: Uint8Array): Promise<CryptoKey> {
  const wrappingKey = await crypto.subtle.importKey(
    'raw', material.slice(0, 32).buffer as ArrayBuffer, 'AES-KW', false, ['unwrapKey'])
  return crypto.subtle.unwrapKey(
    'raw', unb64(wrappedB64).buffer as ArrayBuffer, wrappingKey, 'AES-KW',
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

async function verifies(key: CryptoKey, check: string): Promise<boolean> {
  try {
    return (await decryptField(key, check)) === VERIFY_PLAINTEXT
  } catch {
    return false
  }
}

export async function unlockWithRecovery(bundle: VaultBundle, phrase: string): Promise<UnlockResult> {
  const check = bundle.vault_check
  const wrap = bundle.wraps?.find(w => w.method === 'recovery' && w.kdf?.v === 3)
  if (!check || !wrap) return { ok: false, reason: 'unavailable' }
  let bytes: Uint8Array
  try {
    bytes = recoveryPhraseToBytes(normalizeRecoveryPhrase(phrase))
  } catch {
    return { ok: false, reason: 'format' }
  }
  try {
    const key = await unwrap(wrap.wrapped_mk, await deriveRecoveryWrapKey(bytes))
    if (await verifies(key, check)) return { ok: true, key }
  } catch { /* wrong phrase → AES-KW integrity failure */ }
  return { ok: false, reason: 'wrong' }
}

/** Login-password door: v3 wrap first, then the v2 layout (key derived straight from the password). */
export async function unlockWithPassword(bundle: VaultBundle, password: string): Promise<UnlockResult> {
  const check = bundle.vault_check
  const userId = bundle.user_id
  if (!check || !userId || !password) return { ok: false, reason: 'unavailable' }

  const pw = bundle.wraps?.find(w => w.method === 'password')
  if (pw?.kdf?.salt) {
    try {
      const kek = await deriveKek(password, userId, saltFromB64(pw.kdf.salt), pw.kdf.iter ?? KEK_ITERATIONS)
      const key = await unwrap(pw.wrapped_mk, kek)
      if (await verifies(key, check)) return { ok: true, key }
    } catch { /* fall through */ }
  }
  if (bundle.vault_salt) {
    try {
      const key = await deriveVaultKey(password, userId, saltFromB64(bundle.vault_salt))
      if (await verifies(key, check)) return { ok: true, key }
    } catch { /* fall through */ }
  }
  return { ok: false, reason: 'wrong' }
}

export async function decryptSecret(key: CryptoKey, value: string | null | undefined): Promise<string | null> {
  if (!value) return null
  return isEncryptedField(value) ? decryptField(key, value) : value
}

/** Which unlock methods this bundle can actually offer inside the iframe. */
export function availableDoors(b: VaultBundle): { recovery: boolean; password: boolean; legacy: boolean } {
  const legacy = (b.vault_version ?? 2) < 3
  return {
    recovery: !!b.wraps?.some(w => w.method === 'recovery' && w.kdf?.v === 3),
    // v2 vaults have no password wrap but open with the login password via vault_salt
    password: !!b.wraps?.some(w => w.method === 'password') || (legacy && !!b.vault_salt),
    legacy,
  }
}
