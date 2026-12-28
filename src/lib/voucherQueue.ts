import { isNetworkError } from './net'

/**
 * Voucher writes that have not been confirmed by the server yet.
 *
 * A save is written to the device first and sent from here, so it survives a dead connection, an
 * overloaded server and the app being closed. New vouchers carry their final id from the start,
 * which makes sending one twice harmless.
 *
 * One worker sends everything in order: new vouchers first, then changes to existing ones.
 */
export interface VoucherRow { id: string; [column: string]: unknown }

export interface PendingAdd {
  row: VoucherRow
  createdAt: string
  /** Sent at least once, so the server may already have it even though no answer came back. */
  sent?: boolean
  /** Changed since it was last sent. */
  dirty?: boolean
  /** The server refused it. Kept on the device and tried again on the next start or return. */
  error?: string
}

export interface LogEntry { action: string; details: Record<string, unknown> }

export type PendingOp =
  | { type: 'update'; id: string; data: Record<string, unknown>; storeUsed?: string | null; voucherName?: string; previousBalance?: number; logs?: LogEntry[] }
  | { type: 'delete' | 'archive' | 'unarchive'; id: string; voucherName?: string; balance?: number }

export interface QueueError { message?: string; code?: string }
type Answer = { data?: unknown; error?: QueueError | null }

export interface QueueDeps {
  insert(row: VoucherRow): Promise<Answer>
  /** The row as the server has it, or null data. */
  read(id: string): Promise<Answer>
  apply(op: PendingOp): Promise<Answer>
  online(): boolean
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  onChange(): void
  onAdded(data: VoucherRow, row: VoucherRow): void
  onApplied(op: PendingOp): void
  /** Refused by the server after the user was already told it is on its way. */
  onRejected(name: string, error: QueueError, kind: 'add' | 'change'): void
}

export type Outcome =
  | { status: 'saved'; data?: VoucherRow }
  | { status: 'queued' }
  | { status: 'failed'; error: QueueError }

const RETRY_MS = [2_000, 4_000, 8_000, 15_000, 30_000, 60_000]
/** How long a save waits for the server before it is reported as saved on the device. */
export const ANSWER_WAIT_MS = 1_500
/** Nothing could be stored on the device: then only the server's answer counts. */
const UNSTORED_WAIT_MS = 30_000

const addsKey = (uid: string) => `pending_adds_${uid}`
const opsKey = (uid: string) => `pending_ops_${uid}`

export class VoucherQueue {
  private uid: string | null = null
  private adds: PendingAdd[] = []
  private ops: PendingOp[] = []
  private waiters = new Map<object, (o: Outcome) => void>()
  private running: Promise<void> | null = null
  private again = false
  private failures = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private deps: QueueDeps

  constructor(deps: QueueDeps) { this.deps = deps }

  load(uid: string | null) {
    clearTimeout(this.timer)
    this.uid = uid
    this.adds = uid ? this.read(addsKey(uid)) : []
    this.ops = uid ? this.read(opsKey(uid)) : []
    this.waiters.clear()
    this.failures = 0
    this.running = null
    this.again = false
    this.deps.onChange()
  }

  /** Waiting for the server, not counting saves whose caller is still waiting for the answer. */
  get waiting(): number {
    return [...this.adds, ...this.ops].filter(x => !this.waiters.has(x)).length
  }

  hasChanges(id: string) { return this.ops.some(o => o.id === id) }

  isPendingAdd(id: string) { return this.adds.some(a => a.row.id === id) }

  add(row: VoucherRow, createdAt = new Date().toISOString()): Promise<Outcome> {
    this.adds = this.adds.filter(a => a.row.id !== row.id)
    const entry: PendingAdd = { row, createdAt }
    this.adds.push(entry)
    const stored = this.save()
    return this.wait(entry, stored, () => { this.adds = this.adds.filter(a => a !== entry) })
  }

  /** Takes over a voucher from the previous offline format, without waiting for it. */
  adopt(row: VoucherRow, createdAt: string) {
    this.adds.push({ row, createdAt })
    this.save()
  }

  /** Changes a voucher the server doesn't have yet. */
  patchAdd(id: string, data: Record<string, unknown>) {
    const entry = this.adds.find(a => a.row.id === id)
    if (!entry) return
    entry.row = { ...entry.row, ...data, id }
    entry.dirty = true
    this.save()
    this.kick()
  }

  /** Drops a voucher the server may not have yet. */
  removeAdd(id: string) {
    const entry = this.adds.find(a => a.row.id === id)
    if (!entry) return
    this.adds = this.adds.filter(a => a !== entry)
    // It may have arrived with only the answer lost
    if (entry.sent) this.ops.push({ type: 'delete', id })
    this.save()
    this.kick()
  }

  submit(op: PendingOp): Promise<Outcome> {
    this.ops.push(op)
    const stored = this.save()
    return this.wait(op, stored, () => { this.ops = this.ops.filter(o => o !== op) })
  }

  /** For operations made offline, where nobody waits for an answer. */
  push(op: PendingOp) {
    this.ops.push(op)
    this.save()
    this.kick()
  }

  /**
   * A newer value for `keys` is being written directly: queued changes must not overwrite it
   * later. Returns an undo for when that write fails.
   */
  supersede(id: string, keys: string[]): () => void {
    const before = this.ops
    this.ops = this.ops.flatMap(op => {
      if (op.type !== 'update' || op.id !== id) return [op]
      const rest = Object.entries(op.data).filter(([k]) => !keys.includes(k))
      if (rest.length === Object.keys(op.data).length) return [op]
      return rest.some(([k]) => k !== 'updated_at') ? [{ ...op, data: Object.fromEntries(rest) }] : []
    })
    if (this.ops.length === before.length && this.ops.every((o, i) => o === before[i])) return () => {}
    const dropped = before.filter(o => !this.ops.includes(o))
    this.save()
    return () => {
      const kept = this.ops.filter(o => !(o.type === 'update' && o.id === id))
      this.ops = [...dropped, ...kept]
      this.save()
      this.kick()
    }
  }

  /** The server's list, with what it doesn't know yet laid over it. */
  overlay<T extends { id: string }>(rows: T[], toVoucher: (row: VoucherRow, createdAt: string) => T): T[] {
    // A listed voucher that hasn't changed since it was sent has arrived; only its answer was lost
    const listed = new Set(rows.map(r => r.id))
    const arrived = this.adds.filter(a => a.sent && !a.dirty && !this.waiters.has(a) && listed.has(a.row.id))
    if (arrived.length > 0) {
      this.adds = this.adds.filter(a => !arrived.includes(a))
      this.save()
    }
    const adds = new Map(this.adds.map(a => [a.row.id, a]))
    const out = rows.flatMap(r => {
      if (this.ops.some(o => o.type === 'delete' && o.id === r.id)) return []
      const add = adds.get(r.id)
      let v = add ? { ...r, ...add.row } as T : r
      for (const op of this.ops) {
        if (op.id !== r.id) continue
        if (op.type === 'update') v = { ...v, ...op.data }
        else if (op.type !== 'delete') v = { ...v, is_archived: op.type === 'archive' }
      }
      return [v]
    })
    for (const a of this.adds) if (!listed.has(a.row.id)) out.push(toVoucher(a.row, a.createdAt))
    return out
  }

  /** Sends what is waiting. Safe to call at any time and as often as needed. */
  kick(): Promise<void> {
    clearTimeout(this.timer)
    if (!this.uid) return Promise.resolve()
    if (this.running) { this.again = true; return this.running }
    const uid = this.uid
    const run = this.work(uid).catch(err => { console.error('voucher queue:', err); return true }).then(retry => {
      if (this.running === run) this.running = null
      if (this.uid !== uid) return
      if (this.again) { this.again = false; return this.kick() }
      if (!retry) { this.failures = 0; return }
      const delay = RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)]
      this.timer = setTimeout(() => void this.kick(), delay)
    })
    this.running = run
    return run
  }

  /** The connection is probably back: start over with short pauses. */
  resume() {
    this.failures = 0
    return this.kick()
  }

  // ── internals ──────────────────────────────────────────────────────────────

  /** Returns whether to try again later. */
  private async work(uid: string): Promise<boolean> {
    if (!this.deps.online()) {
      this.releaseWaiters()
      return false // the `online` event resumes it
    }
    const done = new Set<PendingAdd>()
    for (;;) {
      const entry = this.adds.find(a => !done.has(a))
      if (!entry) break
      done.add(entry)
      const answer = await this.sendAdd(entry)
      if (this.uid !== uid) return false
      const present = this.adds.includes(entry)
      if (answer.error) {
        if (isNetworkError(answer.error)) {
          this.releaseWaiters()
          return true
        }
        if (!present) continue
        const alreadyTold = !this.settle(entry, { status: 'failed', error: answer.error })
        if (alreadyTold) {
          const first = !entry.error
          entry.error = answer.error.message ?? 'error'
          if (first) this.deps.onRejected(String(entry.row.store_name ?? ''), answer.error, 'add')
        } else {
          this.adds = this.adds.filter(a => a !== entry)
        }
        this.save()
        continue
      }
      if (present) {
        this.adds = this.adds.filter(a => a !== entry)
        // Edited while it was on its way
        if (entry.dirty) {
          const { id, ...data } = entry.row
          this.ops.push({ type: 'update', id, data })
        }
      }
      // Deleted meanwhile: removeAdd() has already queued the delete
      this.save()
      if (present) {
        const data = { ...(answer.data as VoucherRow), ...(entry.dirty ? entry.row : {}) }
        this.deps.onAdded(data, entry.row)
        this.settle(entry, { status: 'saved', data })
      }
    }
    while (this.ops.length > 0) {
      const op = this.ops[0]
      const { error } = await this.deps.apply(op)
      if (this.uid !== uid) return false
      if (error && isNetworkError(error)) {
        this.releaseWaiters()
        return true
      }
      // Superseded while it was being sent: what replaced it is still in the queue
      const present = this.ops.includes(op)
      this.ops = this.ops.filter(o => o !== op)
      this.save()
      if (!present) continue
      if (error) {
        if (!this.settle(op, { status: 'failed', error })) this.deps.onRejected(op.voucherName ?? '', error, 'change')
      } else {
        this.deps.onApplied(op)
        this.settle(op, { status: 'saved' })
      }
    }
    return false
  }

  private async sendAdd(entry: PendingAdd): Promise<Answer> {
    const changedSinceSent = !!entry.sent && !!entry.dirty
    entry.sent = true
    entry.dirty = false
    this.save()
    const row = entry.row
    let answer = await this.deps.insert(row)
    if (answer.error?.code === '23505') {
      // An earlier attempt did arrive. What the server has may be newer (another device), so it is
      // only overwritten when this device changed the voucher since.
      answer = await this.deps.read(row.id)
      if (!answer.error && !answer.data) answer = { error: { code: '23505', message: 'duplicate key' } }
      else if (!answer.error && changedSinceSent) entry.dirty = true
    }
    if (answer.error && changedSinceSent) entry.dirty = true
    return answer
  }

  private wait(entry: PendingAdd | PendingOp, stored: boolean, drop: () => void): Promise<Outcome> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (stored) this.settle(entry, { status: 'queued' })
        else giveUp()
      }, stored ? ANSWER_WAIT_MS : UNSTORED_WAIT_MS)
      const giveUp = () => {
        drop()
        this.settle(entry, { status: 'failed', error: { message: 'timeout' } })
      }
      this.waiters.set(entry, outcome => {
        clearTimeout(timer)
        if (outcome.status === 'queued' && !stored) {
          drop()
          resolve({ status: 'failed', error: { message: 'timeout' } })
        } else resolve(outcome)
      })
      this.deps.onChange()
      void this.kick()
    })
  }

  private settle(entry: object, outcome: Outcome): boolean {
    const waiter = this.waiters.get(entry)
    if (!waiter) return false
    this.waiters.delete(entry)
    waiter(outcome)
    this.deps.onChange()
    return true
  }

  private releaseWaiters() {
    for (const entry of [...this.waiters.keys()]) this.settle(entry, { status: 'queued' })
  }

  private read<T>(key: string): T[] {
    try {
      const list = JSON.parse(this.deps.storage.getItem(key) || '[]')
      return Array.isArray(list) ? list : []
    } catch { return [] }
  }

  private save(): boolean {
    this.deps.onChange()
    if (!this.uid) return false
    const put = (key: string, list: unknown[]) => {
      if (list.length > 0) this.deps.storage.setItem(key, JSON.stringify(list))
      else this.deps.storage.removeItem(key)
    }
    try {
      put(addsKey(this.uid), this.adds)
      put(opsKey(this.uid), this.ops)
      return true
    } catch { return false }
  }
}
