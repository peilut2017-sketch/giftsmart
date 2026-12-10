import { describe, expect, it } from 'vitest'
import {
  deriveKek, deriveRecoveryWrapKey, deriveVaultKey, encryptField, generateMasterKey, generateRecoverySecret,
  generateSalt, saltToB64, wrapVaultKey,
} from '../../src/lib/e2ee'
import {
  availableDoors, decryptSecret, normalizeRecoveryPhrase, unlockWithPassword, unlockWithRecovery,
  VERIFY_PLAINTEXT, type VaultBundle,
} from '../ui/vault'

// Builds a vault exactly the way the website does (see vaultBundle.ts buildPasswordWrap / buildRecoveryWrap).
async function makeV3(password: string, userId: string) {
  const mk = await generateMasterKey()
  const check = await encryptField(mk, VERIFY_PLAINTEXT)
  const salt = generateSalt()
  const kek = await deriveKek(password, userId, salt, 600_000)
  const { phrase, bytes } = generateRecoverySecret()
  const bundle: VaultBundle = {
    has_vault: true, user_id: userId, vault_check: check, vault_salt: saltToB64(generateSalt()), vault_version: 3,
    wraps: [
      { method: 'password', slot_id: '', wrapped_mk: await wrapVaultKey(mk, kek), kdf: { v: 3, iter: 600_000, salt: saltToB64(salt) } },
      { method: 'recovery', slot_id: '', wrapped_mk: await wrapVaultKey(mk, await deriveRecoveryWrapKey(bytes)), kdf: { v: 3 } },
    ],
  }
  return { mk, bundle, phrase }
}

describe('recovery phrase normalisation', () => {
  it('ignores case, spaces, any dash, newlines and bidi marks', () => {
    const canon = 'ABCDEFGHJKLMNPQRSTUVWXYZ'.slice(0, 24)
    const messy = ' abcd–efgh ‏JKLM\n–NPQR־STUV  wxyz '
    expect(normalizeRecoveryPhrase(messy)).toBe(canon)
  })
})

describe('unlock against a vault built like the website does', () => {
  const uid = '11111111-2222-3333-4444-555555555555'

  it('opens with the recovery phrase typed sloppily, then decrypts a site-encrypted code', async () => {
    const { mk, bundle, phrase } = await makeV3('hunter2-password', uid)
    const sloppy = phrase.toLowerCase().replace(/-/g, '  ')
    const res = await unlockWithRecovery(bundle, sloppy)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.key.extractable).toBe(false)
    const enc = await encryptField(mk, '1234-5678-9012')
    expect(await decryptSecret(res.key, enc)).toBe('1234-5678-9012')
  })

  it('rejects a wrong phrase and a malformed phrase differently', async () => {
    const { bundle } = await makeV3('pw', uid)
    expect(await unlockWithRecovery(bundle, 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ')).toEqual({ ok: false, reason: 'wrong' })
    expect(await unlockWithRecovery(bundle, 'too short')).toEqual({ ok: false, reason: 'format' })
  })

  it('opens with the login password; wrong password fails', async () => {
    const { bundle } = await makeV3('correct horse', uid)
    expect((await unlockWithPassword(bundle, 'correct horse')).ok).toBe(true)
    expect(await unlockWithPassword(bundle, 'wrong')).toEqual({ ok: false, reason: 'wrong' })
  })

  it('supports legacy v2 vaults (key derived directly from the login password)', async () => {
    const mk = await deriveVaultKey('old-pass', uid, new Uint8Array(16).fill(7))
    const bundle: VaultBundle = {
      has_vault: true, user_id: uid, vault_check: await encryptField(mk, VERIFY_PLAINTEXT),
      vault_salt: saltToB64(new Uint8Array(16).fill(7)), vault_version: 2, wraps: [],
    }
    expect(availableDoors(bundle)).toEqual({ recovery: false, password: true, legacy: true })
    const res = await unlockWithPassword(bundle, 'old-pass')
    expect(res.ok).toBe(true)
    expect((await unlockWithPassword(bundle, 'nope')).ok).toBe(false)
    expect(await unlockWithRecovery(bundle, 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ')).toEqual({ ok: false, reason: 'unavailable' })
  })

  it('reports no usable door for a passkey-only vault', async () => {
    const { bundle } = await makeV3('pw', uid)
    const onlyPrf: VaultBundle = { ...bundle, wraps: [{ method: 'prf', slot_id: 'c', wrapped_mk: 'x', kdf: { v: 3 } }] }
    expect(availableDoors(onlyPrf)).toEqual({ recovery: false, password: false, legacy: false })
  })

  it('plaintext (non-e2ee) values pass through decryptSecret untouched', async () => {
    const { bundle } = await makeV3('pw', uid)
    const res = await unlockWithPassword(bundle, 'pw')
    if (!res.ok) throw new Error('unlock failed')
    expect(await decryptSecret(res.key, 'PLAIN-CODE')).toBe('PLAIN-CODE')
    expect(await decryptSecret(res.key, null)).toBeNull()
  })
})
