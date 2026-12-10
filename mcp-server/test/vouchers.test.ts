import { describe, expect, it } from 'vitest'
import { daysUntil, digest, expiryStatus, israelToday, listVouchers, maskCode, toCard, type VoucherRow } from '../src/vouchers'

const TODAY = '2026-12-10'
const row = (o: Partial<VoucherRow> & { id: string }): VoucherRow => ({
  store_name: 'חנות', amount: 100, balance: 100, code: 'ABCD1234EFGH', expiry_date: null,
  is_archived: false, is_e2ee: false, ...o,
})

describe('dates', () => {
  it('counts calendar days like the website', () => {
    expect(daysUntil('2026-12-10', TODAY)).toBe(0)
    expect(daysUntil('2026-12-15', TODAY)).toBe(5)
    expect(daysUntil('2026-12-09', TODAY)).toBe(-1)
    expect(daysUntil('2027-01-01', TODAY)).toBe(22)
    expect(daysUntil(null, TODAY)).toBeNull()
    expect(daysUntil('garbage', TODAY)).toBeNull()
  })
  it('uses the website expiry bands', () => {
    expect(expiryStatus(-1)).toBe('expired')
    expect(expiryStatus(0)).toBe('critical')
    expect(expiryStatus(7)).toBe('critical')
    expect(expiryStatus(8)).toBe('warning')
    expect(expiryStatus(14)).toBe('warning')
    expect(expiryStatus(15)).toBe('ok')
    expect(expiryStatus(null)).toBe('none')
  })
  it('Israel date flips at Israel midnight, not UTC midnight', () => {
    // 22:30 UTC on 9 Dec is already 00:30 on 10 Dec in Israel (UTC+2)
    expect(israelToday(new Date('2026-12-09T22:30:00Z'))).toBe('2026-12-10')
    expect(israelToday(new Date('2026-12-09T21:30:00Z'))).toBe('2026-12-09')
  })
})

describe('masking — a full code must never leave the server', () => {
  it('masks long codes but keeps the last 4', () => {
    expect(maskCode('ABCD1234EFGH', false)).toBe('••••EFGH')
  })
  it('fully masks short codes and encrypted ones', () => {
    expect(maskCode('123456', false)).toBe('••••')
    expect(maskCode('e2ee:AAAA:BBBB', true)).toBe('••••')
    expect(maskCode('', false)).toBeNull()
    expect(maskCode(null, false)).toBeNull()
  })
  it('toCard never contains code/cvv fields or the raw code', () => {
    const card = toCard(row({ id: '1', code: 'SECRET-CODE-9999' }) as VoucherRow & { cvv: string }, TODAY)
    const json = JSON.stringify(card)
    expect(json).not.toContain('SECRET-CODE')
    expect(card).not.toHaveProperty('code')
    expect(card).not.toHaveProperty('cvv')
  })
  it('digest for the model contains no code', () => {
    const opts = { filter: 'all' as const, sort_by: 'expiry' as const, limit: 50 }
    const res = listVouchers([row({ id: '1', code: 'ZZZZ-TOPSECRET-7777' })], opts, TODAY)
    expect(digest(res, opts)).not.toContain('TOPSECRET')
  })
})

describe('listVouchers', () => {
  const rows = [
    row({ id: 'a', store_name: 'שופרסל', balance: 50, expiry_date: '2026-12-12' }),       // 2 days
    row({ id: 'b', store_name: 'קסטרו', balance: 300, expiry_date: '2027-03-01' }),        // far
    row({ id: 'c', store_name: 'פוקס', balance: 10, expiry_date: '2026-12-01' }),          // expired, not archived
    row({ id: 'd', store_name: 'איקאה', balance: 80, expiry_date: null }),                 // no expiry
    row({ id: 'e', store_name: 'זארה', balance: 5, is_archived: true, expiry_date: '2026-12-11' }),
    row({ id: 'f', store_name: 'סופר-פארם', balance: 20, expiry_date: '2026-12-24' }),     // 14 days
  ]
  const base = { filter: 'active' as const, sort_by: 'expiry' as const, limit: 50 }

  it('active = not archived, sorted by expiry with no-expiry last', () => {
    const r = listVouchers(rows, base, TODAY)
    expect(r.vouchers.map(v => v.id)).toEqual(['c', 'a', 'f', 'b', 'd'])
  })
  it('expiring_soon = 0..14 days, not archived, not already expired', () => {
    const r = listVouchers(rows, { ...base, filter: 'expiring_soon' }, TODAY)
    expect(r.vouchers.map(v => v.id)).toEqual(['a', 'f'])
  })
  it('archived and all', () => {
    expect(listVouchers(rows, { ...base, filter: 'archived' }, TODAY).vouchers.map(v => v.id)).toEqual(['e'])
    expect(listVouchers(rows, { ...base, filter: 'all' }, TODAY).vouchers).toHaveLength(6)
  })
  it('sorts by balance (largest first) and can reverse', () => {
    expect(listVouchers(rows, { ...base, sort_by: 'balance' }, TODAY).vouchers.map(v => v.id)).toEqual(['b', 'd', 'a', 'f', 'c'])
    expect(listVouchers(rows, { ...base, sort_by: 'balance', descending: true }, TODAY).vouchers[0].id).toBe('c')
  })
  it('summary counts do not depend on the filter; expired balance is excluded', () => {
    const s = listVouchers(rows, { ...base, filter: 'archived' }, TODAY).summary
    expect(s).toEqual({ active_count: 5, expiring_soon_count: 2, expired_count: 1, archived_count: 1, active_balance: 450 })
  })
  it('search by store; plaintext code searchable, encrypted not', () => {
    expect(listVouchers(rows, { ...base, search: 'קסט' }, TODAY).vouchers.map(v => v.id)).toEqual(['b'])
    const enc = [row({ id: 'x', code: 'e2ee:aGk=:abc', is_e2ee: true })]
    expect(listVouchers(enc, { ...base, search: 'abc' }, TODAY).matched).toBe(0)
    expect(listVouchers([row({ id: 'y', code: 'FINDME99' })], { ...base, search: 'findme' }, TODAY).matched).toBe(1)
  })
  it('limit truncates but reports the real match count', () => {
    const r = listVouchers(rows, { ...base, filter: 'all', limit: 2 }, TODAY)
    expect(r.vouchers).toHaveLength(2)
    expect(r.matched).toBe(6)
  })
  it('tolerates numeric strings / nulls from PostgREST', () => {
    const c = toCard(row({ id: 'n', amount: '12.50', balance: null }), TODAY)
    expect(c.amount).toBe(12.5)
    expect(c.balance).toBe(0)
  })
})
