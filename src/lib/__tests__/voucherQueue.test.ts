import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VoucherQueue, type PendingOp, type QueueDeps, type VoucherRow } from '../voucherQueue'

type Answer = { data?: unknown; error?: { message?: string; code?: string } | null }
const never = () => new Promise<Answer>(() => {})
const lost = async (): Promise<Answer> => ({ error: { message: 'TypeError: Load failed' } })
const refused = async (): Promise<Answer> => ({ error: { code: '42501', message: 'row-level security' } })

/** A server holding rows, whose answers can be interfered with. */
function setup() {
  const server = new Map<string, VoucherRow>()
  const disk = new Map<string, string>()
  const state = { online: true, insert: null as null | (() => Promise<Answer>), apply: null as null | (() => Promise<Answer>), full: false }
  const events: string[] = []
  const deps: QueueDeps = {
    insert: async row => {
      if (state.insert) return state.insert()
      if (server.has(row.id)) return { error: { code: '23505', message: 'duplicate key' } }
      server.set(row.id, row)
      return { data: row }
    },
    read: async id => ({ data: server.get(id) ?? null }),
    apply: async op => {
      if (state.apply) return state.apply()
      if (op.type === 'delete') server.delete(op.id)
      else if (op.type === 'update' && server.has(op.id)) server.set(op.id, { ...server.get(op.id)!, ...op.data })
      return { error: null }
    },
    online: () => state.online,
    storage: {
      getItem: k => disk.get(k) ?? null,
      setItem: (k, v) => { if (state.full) throw new Error('quota'); disk.set(k, v) },
      removeItem: k => { disk.delete(k) },
    },
    onChange: () => {},
    onAdded: d => { events.push('added ' + d.id) },
    onApplied: op => { events.push('applied ' + op.type) },
    onRejected: (name, _e, kind) => { events.push(`rejected ${kind} ${name}`) },
  }
  const open = () => { const q = new VoucherQueue(deps); q.load('u1'); return q }
  return { server, disk, state, events, open }
}
const row = (id = 'a', extra = {}): VoucherRow => ({ id, store_name: 'Shop', balance: 100, ...extra })
const balanceOp = (balance: number): PendingOp => ({ type: 'update', id: 'a', data: { balance }, voucherName: 'Shop' })
const toVoucher = (r: VoucherRow) => r

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('adding a voucher', () => {
  it('answers with the saved row and leaves nothing behind', async () => {
    const t = setup(); const q = t.open()
    expect(await q.add(row())).toMatchObject({ status: 'saved', data: { id: 'a' } })
    expect(t.disk.size).toBe(0)
    expect(q.waiting).toBe(0)
  })

  it('does not keep the user waiting for a server that never answers', async () => {
    const t = setup(); t.state.insert = never; const q = t.open()
    const p = q.add(row())
    await vi.advanceTimersByTimeAsync(1500)
    expect(await p).toEqual({ status: 'queued' })
    expect(q.waiting).toBe(1)
  })

  it('keeps trying after a lost connection until it is in, once', async () => {
    const t = setup(); t.state.insert = lost; const q = t.open()
    expect(await q.add(row())).toEqual({ status: 'queued' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.server.size).toBe(0)
    t.state.insert = null
    await vi.advanceTimersByTimeAsync(60_000)
    expect([...t.server.keys()]).toEqual(['a'])
    expect(t.events).toEqual(['added a'])
    expect(q.waiting).toBe(0)
  })

  it('survives closing the app before the server answered', async () => {
    const t = setup(); t.state.insert = never
    void t.open().add(row())
    await vi.advanceTimersByTimeAsync(100)
    t.state.insert = null
    const reopened = t.open()
    expect(reopened.overlay([], toVoucher)).toMatchObject([{ id: 'a' }])
    await reopened.resume()
    expect(t.server.has('a')).toBe(true)
  })

  it('does not overwrite a newer balance when only the answer was lost', async () => {
    const t = setup()
    t.state.insert = async () => { t.server.set('a', row()); return lost() }
    const q = t.open()
    await q.add(row())
    t.server.set('a', row('a', { balance: 40 })) // spent on another device
    t.state.insert = null
    await q.resume()
    expect(t.server.get('a')?.balance).toBe(40)
    expect(q.waiting).toBe(0)
  })

  it('sends what was edited while the first version was on its way', async () => {
    const t = setup(); let answer!: (a: Answer) => void
    t.state.insert = () => new Promise(r => { answer = r })
    const q = t.open(); const p = q.add(row())
    await vi.advanceTimersByTimeAsync(1500); await p
    q.patchAdd('a', { balance: 70 })
    t.server.set('a', row()); t.state.insert = null
    answer({ data: row() })
    await vi.advanceTimersByTimeAsync(0)
    expect(t.server.get('a')?.balance).toBe(70)
  })

  it('removes it from the server when deleted before the answer came', async () => {
    const t = setup(); t.state.insert = async () => { t.server.set('a', row()); return lost() }
    const q = t.open(); await q.add(row())
    t.state.insert = null
    q.removeAdd('a')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(t.server.size).toBe(0)
    expect(q.waiting).toBe(0)
  })

  it('hands a refusal back to the form', async () => {
    const t = setup(); t.state.insert = refused; const q = t.open()
    expect(await q.add(row())).toMatchObject({ status: 'failed', error: { code: '42501' } })
    expect(t.disk.size).toBe(0)
  })

  it('keeps a voucher refused after the user moved on, and says so once', async () => {
    const t = setup(); t.state.insert = lost; const q = t.open(); await q.add(row())
    t.state.insert = refused
    await q.resume(); await q.resume()
    expect(t.events).toEqual(['rejected add Shop'])
    expect(q.overlay([], toVoucher)).toHaveLength(1)
  })

  it('never claims to have saved when the device storage is full', async () => {
    const t = setup(); t.state.full = true; t.state.insert = lost; const q = t.open()
    expect(await q.add(row())).toMatchObject({ status: 'failed' })
    expect(q.waiting).toBe(0)
  })

  it('waits for the connection when offline', async () => {
    const t = setup(); t.state.online = false; const q = t.open()
    expect(await q.add(row())).toEqual({ status: 'queued' })
    t.state.online = true
    await q.resume()
    expect(t.server.has('a')).toBe(true)
  })

  it('never sends one user’s voucher as another', async () => {
    const t = setup(); t.state.insert = lost; const q = t.open(); await q.add(row())
    t.state.insert = null
    q.load('u2'); await q.resume()
    expect(t.server.size).toBe(0)
    q.load('u1'); await q.resume()
    expect(t.server.has('a')).toBe(true)
  })
})

describe('changing a voucher', () => {
  it('applies queued balances in order, the last one winning', async () => {
    const t = setup(); t.server.set('a', row()); t.state.apply = lost; const q = t.open()
    await q.submit(balanceOp(80)); await q.submit(balanceOp(50))
    expect(q.overlay([...t.server.values()], toVoucher)[0].balance).toBe(50)
    t.state.apply = null
    await q.resume()
    expect(t.server.get('a')?.balance).toBe(50)
    expect(q.waiting).toBe(0)
  })

  it('reports a refused change to the caller and drops it', async () => {
    const t = setup(); t.server.set('a', row()); t.state.apply = refused; const q = t.open()
    expect(await q.submit(balanceOp(80))).toMatchObject({ status: 'failed' })
    expect(q.waiting).toBe(0)
  })

  it('does not let an old queued balance overwrite a newer direct write', async () => {
    const t = setup(); t.server.set('a', row()); t.state.apply = lost; const q = t.open()
    await q.submit(balanceOp(80))
    const undo = q.supersede('a', ['balance', 'code'])
    expect(q.waiting).toBe(0)
    undo()
    expect(q.waiting).toBe(1)
    q.supersede('a', ['balance'])
    t.server.set('a', row('a', { balance: 10 })); t.state.apply = null
    await q.resume()
    expect(t.server.get('a')?.balance).toBe(10)
  })
})
