// Pure voucher logic (no I/O) so it can be unit-tested. Mirrors the website's
// definitions in src/utils/helpers.ts (expiry bands) and VoucherContext
// (active = not archived).

export type ExpiryStatus = 'expired' | 'critical' | 'warning' | 'ok' | 'none'
export type VoucherFilter = 'active' | 'expiring_soon' | 'archived' | 'all'
export type VoucherSort = 'expiry' | 'balance'

/** Columns read from `vouchers`. `code` is read only to derive a masked hint — never returned. */
export const VOUCHER_COLUMNS = [
  'id', 'store_name', 'item_name', 'amount', 'balance', 'code', 'expiry_date',
  'categories', 'tags', 'source', 'is_archived', 'archive_reason',
  'is_shared', 'is_locked', 'is_e2ee', 'value_percent', 'created_at', 'updated_at',
].join(',')

export interface VoucherRow {
  id: string
  store_name: string
  item_name?: string | null
  amount: number | string | null
  balance: number | string | null
  code?: string | null
  expiry_date?: string | null
  categories?: string[] | null
  tags?: string[] | null
  source?: string | null
  is_archived?: boolean | null
  archive_reason?: string | null
  is_shared?: boolean | null
  is_locked?: boolean | null
  is_e2ee?: boolean | null
  value_percent?: number | null
  created_at?: string
  updated_at?: string
}

/** What the model and the UI see. Never contains a full code or CVV. */
export interface VoucherCard {
  id: string
  store_name: string
  item_name: string | null
  amount: number
  balance: number
  expiry_date: string | null
  days_left: number | null
  expiry_status: ExpiryStatus
  is_archived: boolean
  archive_reason: string | null
  is_shared: boolean
  is_locked: boolean
  is_e2ee: boolean
  /** Masked hint, e.g. "••••1234"; null when the voucher has no code. */
  code_hint: string | null
  categories: string[]
  tags: string[]
  source: string | null
}

export const EXPIRING_SOON_DAYS = 14

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : 0
}

/** Today's calendar date in Israel (YYYY-MM-DD). The Worker runs in UTC, the users do not. */
export function israelToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now)
}

/** Calendar days from `today` to `date` (both YYYY-MM-DD); null for a missing/invalid date. */
export function daysUntil(date: string | null | undefined, today: string): number | null {
  if (!date) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date)
  if (!m) return null
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3])
  const [ty, tm, td] = today.split('-').map(Number)
  return Math.round((t - Date.UTC(ty, tm - 1, td)) / 86_400_000)
}

export function expiryStatus(days: number | null): ExpiryStatus {
  if (days === null) return 'none'
  if (days < 0) return 'expired'
  if (days <= 7) return 'critical'
  if (days <= EXPIRING_SOON_DAYS) return 'warning'
  return 'ok'
}

/** Masked code hint. Short codes are fully masked (their last 4 chars would be most of the code). */
export function maskCode(code: string | null | undefined, isE2ee: boolean): string | null {
  if (isE2ee) return '••••'
  if (!code) return null
  const c = code.trim()
  if (!c) return null
  return c.length >= 8 ? `••••${c.slice(-4)}` : '••••'
}

export function toCard(row: VoucherRow, today: string): VoucherCard {
  const days = daysUntil(row.expiry_date, today)
  const e2ee = row.is_e2ee === true
  return {
    id: row.id,
    store_name: row.store_name,
    item_name: row.item_name ?? null,
    amount: num(row.amount),
    balance: num(row.balance),
    expiry_date: row.expiry_date ?? null,
    days_left: days,
    expiry_status: expiryStatus(days),
    is_archived: row.is_archived === true,
    archive_reason: row.archive_reason ?? null,
    is_shared: row.is_shared === true,
    is_locked: row.is_locked === true,
    is_e2ee: e2ee,
    code_hint: maskCode(row.code, e2ee),
    categories: row.categories ?? [],
    tags: row.tags ?? [],
    source: row.source ?? null,
  }
}

/** Same fields the website's search covers; the code only when it is plaintext. */
export function matchesQuery(row: VoucherRow, query: string): boolean {
  const q = query.toLowerCase().trim()
  if (!q) return true
  const code = row.is_e2ee ? '' : row.code ?? ''
  return [row.store_name, row.item_name, code, row.source, ...(row.categories ?? []), ...(row.tags ?? [])]
    .some(p => p != null && p.toLowerCase().includes(q))
}

export interface ListOptions {
  filter: VoucherFilter
  sort_by: VoucherSort
  descending?: boolean
  search?: string
  limit: number
}

export interface ListResult {
  vouchers: VoucherCard[]
  matched: number
  summary: {
    active_count: number
    expiring_soon_count: number
    expired_count: number
    archived_count: number
    /** Sum of balances of active (non-archived, non-expired) vouchers. */
    active_balance: number
  }
}

function byExpiry(a: VoucherCard, b: VoucherCard): number {
  // nulls (no expiry) last
  if (a.days_left === null && b.days_left === null) return 0
  if (a.days_left === null) return 1
  if (b.days_left === null) return -1
  return a.days_left - b.days_left
}

export function listVouchers(rows: VoucherRow[], opts: ListOptions, today: string): ListResult {
  const cards = rows.map(r => ({ row: r, card: toCard(r, today) }))

  const live = cards.filter(c => !c.card.is_archived)
  const summary = {
    active_count: live.length,
    expiring_soon_count: live.filter(c => c.card.days_left !== null && c.card.days_left >= 0 && c.card.days_left <= EXPIRING_SOON_DAYS).length,
    expired_count: live.filter(c => c.card.expiry_status === 'expired').length,
    archived_count: cards.length - live.length,
    active_balance: round2(live.filter(c => c.card.expiry_status !== 'expired').reduce((s, c) => s + c.card.balance, 0)),
  }

  const picked = cards.filter(({ card }) => {
    switch (opts.filter) {
      case 'active': return !card.is_archived
      case 'archived': return card.is_archived
      case 'expiring_soon':
        return !card.is_archived && card.days_left !== null && card.days_left >= 0 && card.days_left <= EXPIRING_SOON_DAYS
      default: return true
    }
  }).filter(({ row }) => !opts.search || matchesQuery(row, opts.search))
    .map(c => c.card)

  const cmp = opts.sort_by === 'balance'
    ? (a: VoucherCard, b: VoucherCard) => b.balance - a.balance || byExpiry(a, b)
    : (a: VoucherCard, b: VoucherCard) => byExpiry(a, b) || b.balance - a.balance
  picked.sort(opts.descending ? (a, b) => -cmp(a, b) : cmp)

  return { vouchers: picked.slice(0, opts.limit), matched: picked.length, summary }
}

const round2 = (n: number) => Math.round(n * 100) / 100

/** Short plain-text digest for the model (no codes). */
export function digest(res: ListResult, opts: ListOptions): string {
  const s = res.summary
  const head = `Wallet: ${s.active_count} active vouchers (₪${s.active_balance} usable balance), ${s.expiring_soon_count} expiring within ${EXPIRING_SOON_DAYS} days, ${s.expired_count} expired but not archived, ${s.archived_count} archived. ` +
    `Showing filter="${opts.filter}" sorted by ${opts.sort_by}: ${res.vouchers.length} of ${res.matched}.`
  const lines = res.vouchers.slice(0, 30).map(v =>
    `- ${v.store_name}${v.item_name ? ` (${v.item_name})` : ''}: balance ₪${v.balance}` +
    (v.expiry_date ? `, expires ${v.expiry_date}${v.days_left !== null && v.days_left < 0 ? ' (expired)' : ''}` : '') +
    `${v.is_archived ? ', archived' : ''}${v.is_locked ? ', locked' : ''}${v.is_e2ee ? ', encrypted' : ''} [id ${v.id}]`)
  return [head, ...lines,
    'An interactive wallet is shown to the user, so do not repeat the full list. Voucher codes are never included here.'].join('\n')
}
