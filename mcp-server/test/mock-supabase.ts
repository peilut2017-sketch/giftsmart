// Local stand-in for Supabase (PostgREST) used to exercise the MCP server and UI without
// any real credentials. It serves INVENTED vouchers and a real vault built with the
// website's own crypto primitives (recovery phrase + password), and it rejects any request
// whose bearer token is not the expected test token — proving the user's token is forwarded.
//
//   npx tsx test/mock-supabase.ts        (listens on :54399, writes test/.mock-fixture.json)

import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
import {
  deriveKek, deriveRecoveryWrapKey, encryptField, generateMasterKey, generateRecoverySecret,
  generateSalt, saltToB64, wrapVaultKey,
} from '../../src/lib/e2ee'

export const USER_ID = '00000000-0000-4000-8000-00000000a001'
const PASSWORD = 'test-password-123'

function fakeJwt(sub: string) {
  const b = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b({ alg: 'HS256', typ: 'JWT' })}.${b({ sub, role: 'authenticated', exp: 4102444800 })}.mock-signature`
}
const TOKEN = fakeJwt(USER_ID)

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)

async function main() {
  const mk = await generateMasterKey()
  const { phrase, bytes } = generateRecoverySecret()
  const salt = generateSalt()
  const kek = await deriveKek(PASSWORD, USER_ID, salt, 600_000)
  const bundle = {
    vault_salt: saltToB64(generateSalt()),
    vault_check: await encryptField(mk, 'GiftSmart-E2EE-OK'),
    vault_version: 3,
    wraps: [
      { method: 'password', slot_id: '', wrapped_mk: await wrapVaultKey(mk, kek), kdf: { v: 3, alg: 'PBKDF2-SHA256', iter: 600_000, salt: saltToB64(salt) } },
      { method: 'recovery', slot_id: '', wrapped_mk: await wrapVaultKey(mk, await deriveRecoveryWrapKey(bytes)), kdf: { v: 3 } },
      { method: 'prf', slot_id: 'cred-1', wrapped_mk: 'AAAA', kdf: { v: 3 } },
    ],
  }

  const rows = [
    { id: '10000000-0000-4000-8000-000000000001', store_name: 'שופרסל', item_name: null, amount: 200, balance: 135.5, code: '7788-1122-3344-5566', cvv: null, expiry_date: day(5), categories: ['מזון'], tags: [], source: null, is_archived: false, archive_reason: null, is_shared: false, is_locked: false, is_e2ee: false, value_percent: null },
    { id: '10000000-0000-4000-8000-000000000002', store_name: 'קסטרו', item_name: 'שובר מתנה', amount: 500, balance: 500, code: 'CASTRO-9921-AB77', cvv: '123', expiry_date: day(120), categories: ['אופנה'], tags: ['מתנה'], source: 'buyme', is_archived: false, archive_reason: null, is_shared: true, is_locked: false, is_e2ee: false, value_percent: null },
    { id: '10000000-0000-4000-8000-000000000003', store_name: 'איקאה', item_name: null, amount: 300, balance: 80, code: await encryptField(mk, 'IKEA-SECRET-4455-6677'), cvv: await encryptField(mk, '987'), expiry_date: day(40), categories: [], tags: [], source: null, is_archived: false, archive_reason: null, is_shared: false, is_locked: true, is_e2ee: true, value_percent: null },
    { id: '10000000-0000-4000-8000-000000000004', store_name: 'פוקס', item_name: null, amount: 100, balance: 0, code: 'FOX00112233', cvv: null, expiry_date: day(-20), categories: [], tags: [], source: null, is_archived: true, archive_reason: 'מומש במלואו', is_shared: false, is_locked: false, is_e2ee: false, value_percent: null },
    { id: '10000000-0000-4000-8000-000000000005', store_name: 'סופר-פארם', item_name: null, amount: 150, balance: 150, code: 'SP-5566', cvv: null, expiry_date: day(11), categories: [], tags: [], source: null, is_archived: false, archive_reason: null, is_shared: false, is_locked: false, is_e2ee: false, value_percent: null },
    { id: '10000000-0000-4000-8000-000000000006', store_name: 'זארה', item_name: null, amount: 250, balance: 250, code: 'ZARA-NOEXPIRY-0001', cvv: null, expiry_date: null, categories: [], tags: [], source: null, is_archived: false, archive_reason: null, is_shared: false, is_locked: false, is_e2ee: false, value_percent: null },
  ]

  writeFileSync(new URL('./.mock-fixture.json', import.meta.url), JSON.stringify({
    token: TOKEN, userId: USER_ID, recoveryPhrase: phrase, password: PASSWORD,
    plaintextCodes: { shufersal: rows[0].code, castro: rows[1].code, ikeaE2eeSecret: 'IKEA-SECRET-4455-6677' },
  }, null, 2))

  const log: string[] = []
  createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const auth = req.headers.authorization
    const send = (code: number, body: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
    log.push(`${req.method} ${url.pathname}${url.search}`)
    if (url.pathname === '/__log') return send(200, log)
    if (auth !== `Bearer ${TOKEN}` || !req.headers.apikey) return send(401, { message: 'JWT invalid' })
    if (url.pathname === '/rest/v1/vouchers') {
      const id = url.searchParams.get('id')?.replace('eq.', '')
      return send(200, id ? rows.filter(r => r.id === id) : rows.map(r => ({ ...r, cvv: undefined })))
    }
    if (url.pathname === '/rest/v1/rpc/get_vault_bundle') return send(200, bundle)
    send(404, { message: 'not found' })
  }).listen(54399, () => console.log('mock supabase on :54399; fixture written'))
}
main()
