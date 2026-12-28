import { createContext, useContext, useEffect, useState, useCallback, useRef, type ReactNode } from 'react'
import toast from '../lib/toast'
import { track } from '@vercel/analytics'
import { phCapture } from '../lib/posthog'
import { supabase } from '../lib/supabase'
import { translate } from '../lib/i18n'
import { useAuth } from './AuthContext'
import type { Voucher, SuperVoucher, Category, Store } from '../types'
import { DEFAULT_CATEGORIES } from '../types'
import { sendInviteEmail } from '../lib/emailService'
import { getExpiryStatus } from '../utils/helpers'
import { findSuperVoucherByName } from '../lib/superVoucherMatch'
import { isNetworkError, withTimeout } from '../lib/net'
import { VoucherQueue, type LogEntry, type PendingOp, type QueueDeps, type VoucherRow } from '../lib/voucherQueue'
import { useIntroHold } from '../lib/intro'

export interface VoucherShare {
  id: string
  shared_with_email: string
  shared_with_user_id: string | null
  created_at: string
}

/**
 * A voucher to create. `id` is a UUID chosen by the form and kept across its attempts: when a save
 * times out nobody knows whether the row was written, and repeating it with the same id can never
 * create a second voucher.
 */
export type NewVoucher = Omit<Voucher, 'id' | 'user_id' | 'wallet_id' | 'created_at' | 'updated_at'> & { id?: string }

interface VoucherContextType {
  vouchers: Voucher[]
  archivedVouchers: Voucher[]
  superVouchers: SuperVoucher[]
  categories: Category[]
  stores: Store[]
  sharedWithMe: Voucher[]
  walletId: string | null
  walletName: string
  walletError: string | null
  loading: boolean
  /** The store / product suggestions of the add-voucher form. */
  catalogStatus: 'loading' | 'ready' | 'error'
  reloadCatalog: () => void
  isOnline: boolean
  pendingOpsCount: number
  addVoucher: (v: NewVoucher) => Promise<Voucher | null>
  updateVoucher: (id: string, data: Partial<Voucher>, storeUsed?: string | null) => Promise<void>
  deleteVoucher: (id: string) => Promise<void>
  archiveVoucher: (id: string, reason?: string) => Promise<void>
  unarchiveVoucher: (id: string) => Promise<void>
  archiveExpired: () => Promise<void>
  syncToCloud: () => Promise<void>
  addStore: (name: string) => Promise<Store>
  addSuperVoucher: (sv: Omit<SuperVoucher, 'id' | 'wallet_id' | 'created_at' | 'updated_at'>) => Promise<void>
  updateSuperVoucher: (id: string, data: Partial<SuperVoucher>) => Promise<void>
  deleteSuperVoucher: (id: string) => Promise<void>
  previewCatalogLink: (superVoucherId: string, productKey: string) => Promise<{ current_stores: string[]; catalog_stores: string[]; would_add: string[]; would_remove: string[] } | null>
  linkCatalogProduct: (superVoucherId: string, productKey: string, manualExtras: string[]) => Promise<void>
  unlinkCatalogProduct: (superVoucherId: string) => Promise<void>
  addCategory: (name: string, emoji?: string) => Promise<void>
  inviteMember: (email: string) => Promise<'added' | 'not_found'>
  removeMember: (userId: string) => Promise<void>
  updateWalletName: (name: string) => Promise<void>
  refreshVouchers: () => Promise<void>
  createShareToken: (voucherId: string, expiresInDays?: number, codeOverride?: string) => Promise<string>
  deleteShareToken: (token: string) => Promise<void>
  getShareTokens: (voucherId: string) => Promise<Array<{ token: string; expires_at: string | null; view_count: number; created_at: string }>>
  shareVoucherWithUser: (voucherId: string, email: string) => Promise<'shared' | 'already_shared' | 'not_found'>
  getVoucherShares: (voucherId: string) => Promise<VoucherShare[]>
  unshareVoucher: (voucherId: string, email: string) => Promise<void>
  updateSharedVoucherBalance: (voucherId: string, newBalance: number, storeUsed?: string | null) => Promise<void>
  getActivityLog: (limit?: number) => Promise<ActivityLogEntry[]>
  getVoucherActivityLog: (voucherId: string) => Promise<ActivityLogEntry[]>
  logAction: (action: ActivityLogEntry['action'], voucherName: string, voucherId?: string, details?: Record<string, any>) => void
  createGift: (voucherId: string, recipientEmail: string | null, message: string, sendAt: Date, codeOverride?: string, cvvOverride?: string) => Promise<string | null>
  cancelGift: (giftId: string) => Promise<void>
  getPendingGifts: (voucherId: string) => Promise<PendingGift[]>
}

export interface PendingGift {
  id: string
  recipient_email: string
  message: string | null
  send_at: string
  email_sent_at: string | null
  created_at: string
}

export interface ActivityLogEntry {
  id: string
  action: 'add' | 'edit' | 'balance_update' | 'archive' | 'unarchive' | 'delete'
    | 'gift_sent' | 'gift_link' | 'gift_received' | 'gift_balance_update' | 'gift_cancelled'
    | 'share_link' | 'share_email' | 'share_link_deleted' | 'unshare_email'
    | 'list_for_sale' | 'cancel_sale'
    | 'system_password_change' | 'system_biometric_link' | 'system_telegram_link'
    | 'system_wallet_share' | 'system_payment_method_add' | 'system_payment_method_remove'
    | 'system_voucher_purchase'
  voucher_id: string | null
  voucher_name: string
  details: Record<string, any>
  created_at: string
}

const VoucherContext = createContext<VoucherContextType | undefined>(undefined)

const CACHE_KEY_PREFIX = 'vouchers_cache_'
const VOUCHERS_VIEW = 'vouchers'
// Must start with CACHE_KEY_PREFIX: logout clears every key with that prefix.
const META_KEY_PREFIX = 'vouchers_cache_meta_'
const QUERY_TIMEOUT_MS = 8000
const SAVE_TIMEOUT_MS = 12_000
/** Stores, products and categories rarely change; vouchers are re-read after this on return to the app. */
const CATALOG_TTL_MS = 10 * 60_000
const FOREGROUND_REFRESH_MS = 60_000
/** localStorage holds ~5MB and the vouchers themselves need it more than the product list. */
const MAX_CACHED_PRODUCTS_CHARS = 600_000

interface WalletMeta {
  walletId?: string
  walletName?: string
  stores?: Store[]
  superVouchers?: SuperVoucher[]
  customCategories?: Category[]
  catalogAt?: number
}
function readMeta(userId: string): WalletMeta {
  try { return JSON.parse(localStorage.getItem(META_KEY_PREFIX + userId) || '{}') as WalletMeta } catch { return {} }
}
function writeMeta(userId: string, patch: WalletMeta) {
  try {
    const next = { ...readMeta(userId), ...patch }
    if (next.superVouchers && JSON.stringify(next.superVouchers).length > MAX_CACHED_PRODUCTS_CHARS) {
      // Without the products the cached catalog is incomplete, so it must not count as fresh
      delete next.superVouchers
      delete next.catalogAt
    }
    localStorage.setItem(META_KEY_PREFIX + userId, JSON.stringify(next))
  } catch { /* storage full or unavailable */ }
}

type QueryResult = { data: any; error?: any; status?: number }
/** Pauses before the store list is tried again by itself. */
const CATALOG_RETRY_MS = [3_000, 8_000, 20_000, 60_000]

/**
 * Runs a query with a deadline and, when the connection (not the database) failed, again after a
 * short pause. Always resolves; the caller looks at `error`. Only for calls that are safe to
 * repeat: reads, updates by id, and inserts that carry their own id.
 */
async function runQuery(make: () => PromiseLike<any>, { ms = QUERY_TIMEOUT_MS, tries = 2 } = {}): Promise<QueryResult> {
  let last: QueryResult = { data: null, error: { message: 'timeout' } }
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, 600 * attempt))
    last = await withTimeout<QueryResult>(make(), ms).catch(e => ({ data: null, error: { message: String(e?.message ?? e) } }))
    // A 5xx without a database code (gateway, proxy) is an outage, not an answer
    if (last.error && !last.error.code && (last.status ?? 0) >= 500) last = { ...last, error: { message: last.error.message, code: String(last.status) } }
    if (!isNetworkError(last.error)) return last
  }
  return last
}

// The Voucher type declares categories/tags as non-null arrays and balance as a
// number, so NOTHING downstream guards them — a single NULL column from a legacy
// row or an RPC that doesn't populate an array would crash Home/Search/Stats with
// "x is not iterable". Normalize every row as it enters the app so those
// invariants actually hold.
function normalizeVoucher(v: any): Voucher {
  return {
    ...v,
    categories: Array.isArray(v?.categories) ? v.categories : [],
    tags: Array.isArray(v?.tags) ? v.tags : [],
    balance: typeof v?.balance === 'number' && !Number.isNaN(v.balance) ? v.balance : Number(v?.balance) || 0,
    amount: typeof v?.amount === 'number' && !Number.isNaN(v.amount) ? v.amount : Number(v?.amount) || 0,
  }
}
function normalizeVouchers(rows: any[] | null | undefined): Voucher[] {
  return Array.isArray(rows) ? rows.map(normalizeVoucher) : []
}

/** What a voucher that isn't on the server yet looks like in the lists. */
function rowToVoucher(row: VoucherRow, createdAt: string): Voucher {
  return normalizeVoucher({ wallet_id: 'local', created_at: createdAt, updated_at: createdAt, ...row })
}

export function VoucherProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const [vouchers, setVouchers] = useState<Voucher[]>([])
  const [archivedVouchers, setArchivedVouchers] = useState<Voucher[]>([])
  const [superVouchers, setSuperVouchers] = useState<SuperVoucher[]>([])
  const [categories, setCategories] = useState<Category[]>(DEFAULT_CATEGORIES)
  const [stores, setStores] = useState<Store[]>([])
  const [sharedWithMe, setSharedWithMe] = useState<Voucher[]>([])
  const [walletId, setWalletId] = useState<string | null>(null)
  const walletIdRef = useRef<string | null>(null)
  const vouchersRef = useRef<Voucher[]>([])
  const archivedVouchersRef = useRef<Voucher[]>([])
  const [walletName, setWalletName] = useState('ארנק השוברים שלי')
  const [walletError, setWalletError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  // On a device with nothing cached the opening animation stays until the vouchers are here,
  // so the wallet doesn't open on "no vouchers yet" and then fill up.
  const [answeredFor, setAnsweredFor] = useState<string | null>(null)
  useIntroHold(!!user && answeredFor !== user.id && vouchers.length === 0, 3000)
  const [isOnline, setIsOnline] = useState(navigator.onLine)
  const [queuedCount, setQueuedCount] = useState(0)
  const queueHandlersRef = useRef<Omit<QueueDeps, 'online' | 'storage' | 'onChange'> | null>(null)
  // One queue for the provider's lifetime; the handlers below it always see the current state.
  const [queue] = useState(() => {
    const later = { error: { message: 'connection not ready' } }
    const q: VoucherQueue = new VoucherQueue({
      insert: row => queueHandlersRef.current?.insert(row) ?? Promise.resolve(later),
      read: id => queueHandlersRef.current?.read(id) ?? Promise.resolve(later),
      apply: op => queueHandlersRef.current?.apply(op) ?? Promise.resolve(later),
      onAdded: (data, row) => queueHandlersRef.current?.onAdded(data, row),
      onApplied: op => queueHandlersRef.current?.onApplied(op),
      onRejected: (name, error, kind) => queueHandlersRef.current?.onRejected(name, error, kind),
      online: () => navigator.onLine,
      storage: localStorage,
      onChange: () => setQueuedCount(q.waiting),
    })
    return q
  })
  const [catalogStatus, setCatalogStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const catalogAtRef = useRef(0)
  const lastFetchAtRef = useRef(0)
  // Bumped by every local change, so a list fetched before it is not laid over it
  const mutationSeqRef = useRef(0)
  const hydratedForRef = useRef<string | null>(null)
  const walletCheckedRef = useRef(false)
  const activeUserIdRef = useRef<string | null>(null)
  const inFlightRef = useRef<{ promise: Promise<void>; force: boolean; user: unknown } | null>(null)

  const prevIsOnlineRef = useRef(navigator.onLine)

  // Keep refs in sync so async functions always read the latest lists
  useEffect(() => { vouchersRef.current = vouchers }, [vouchers])
  useEffect(() => { archivedVouchersRef.current = archivedVouchers }, [archivedVouchers])

  useEffect(() => {
    const handleOnline = () => setIsOnline(true)
    const handleOffline = () => setIsOnline(false)
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [])

  // useCallback + declared above its callers on purpose: as a plain function it was
  // rebuilt every render, and syncToCloud lists it as a dependency — so that callback
  // (and every effect keyed on it) was invalidated on every single render.
  const logAction = useCallback(async (
    action: ActivityLogEntry['action'],
    voucherName: string,
    voucherId?: string,
    details: Record<string, any> = {}
  ) => {
    if (!user) return
    // voucher_id references the vouchers table: one the server doesn't have yet would make the
    // whole insert silently fail, which is how entries used to go missing.
    const safeVoucherId = voucherId && !queue.isPendingAdd(voucherId) ? voucherId : null
    // Fire and forget — don't block the main operation on logging
    Promise.resolve(supabase.from('activity_log').insert({
      user_id: user.id,
      wallet_id: walletIdRef.current,
      action,
      voucher_id: safeVoucherId,
      voucher_name: voucherName,
      details,
    })).then(() => {}).catch(() => {})
  }, [user, queue])

  const saveToCache = useCallback((userId: string, active: Voucher[], archived: Voucher[]) => {
    try {
      localStorage.setItem(CACHE_KEY_PREFIX + userId, JSON.stringify({ active, archived }))
    } catch {}
  }, [])

  // Single commit point for voucher-list mutations. Reads/writes go through the
  // refs SYNCHRONOUSLY so a bulk loop (archive/delete several in one tick) chains
  // correctly instead of each call clobbering the previous with a stale closure
  // array — the "deleted rows reappear" bug. Cache is derived from the same arrays.
  const commitVoucherState = useCallback((nextActive: Voucher[], nextArchived: Voucher[]) => {
    mutationSeqRef.current++
    vouchersRef.current = nextActive
    archivedVouchersRef.current = nextArchived
    setVouchers(nextActive)
    setArchivedVouchers(nextArchived)
    if (user) saveToCache(user.id, nextActive, nextArchived)
  }, [user, saveToCache])

  const loadFromCache = useCallback((userId: string) => {
    try {
      const data = JSON.parse(localStorage.getItem(CACHE_KEY_PREFIX + userId) || '{}')
      const rows = [...normalizeVouchers(data.active), ...normalizeVouchers(data.archived)]
      // Vouchers added offline by an older version: hand them to the queue
      for (const v of rows.filter(x => x.id.startsWith('local-'))) {
        const row: VoucherRow = { ...v, id: crypto.randomUUID() }
        delete row.created_at
        delete row.updated_at
        if (row.wallet_id === 'local') delete row.wallet_id
        queue.adopt(row, v.created_at)
      }
      const all = queue.overlay(rows.filter(v => !v.id.startsWith('local-') && !queue.isPendingAdd(v.id)), rowToVoucher)
      if (all.length === 0) return
      // Written back so an adopted voucher isn't adopted again on the next start
      commitVoucherState(all.filter(v => !v.is_archived), all.filter(v => v.is_archived))
    } catch {}
  }, [queue, commitVoucherState])

  const resolveWallet = useCallback(async (): Promise<string | null> => {
    if (!user) return null
    // ── Step 1: try the SECURITY DEFINER RPC (atomic get-or-create) ──
    let resolvedId: string | null = null
    const { data: rpcId, error: rpcErr } = await runQuery(() => supabase.rpc('get_or_create_user_wallet'))

    if (!rpcErr && rpcId) {
      resolvedId = rpcId
    } else if (isNetworkError(rpcErr)) {
      // No connection says nothing about whether a wallet exists — never create one on a guess
      throw new Error(translate('ctx.connection.slow'))
    } else {
      // ── Step 2: RPC missing/failed — try direct wallet_members SELECT ──
      if (import.meta.env.DEV) console.warn('RPC get_or_create_user_wallet failed, trying direct query:', rpcErr?.message)
      const { data: memberRows, error: memberErr } = await (supabase
        .from('wallet_members')
        .select('wallet_id')
        .eq('user_id', user.id)
        .order('created_at')
        .limit(1) as any)

      if (!memberErr && memberRows?.[0]?.wallet_id) {
        resolvedId = memberRows[0].wallet_id
      } else {
        // ── Step 3: no wallet at all — create one via direct insert ──
        if (import.meta.env.DEV) console.warn('No wallet_members row found, creating wallet directly')
        const { data: newWallet, error: walletCreateErr } = await (supabase
          .from('wallets')
          .insert({ name: 'ארנק השוברים שלי', owner_id: user.id })
          .select('id')
          .single() as any)

        if (walletCreateErr || !newWallet?.id) {
          const msg = rpcErr?.message || walletCreateErr?.message || 'לא ידוע'
          if (msg.includes('does not exist') || msg.includes('42883')) {
            setWalletError('הפונקציה get_or_create_user_wallet חסרה — הרץ את supabase-complete-fix.sql ב-Supabase')
          } else {
            setWalletError('שגיאה בהגדרת הארנק: ' + msg + ' — הרץ את supabase-complete-fix.sql ב-Supabase')
          }
          return null
        }
        resolvedId = newWallet.id
        // Best-effort: add user to wallet_members
        await Promise.resolve(supabase.from('wallet_members').insert({
          wallet_id: resolvedId,
          user_id: user.id,
          email: user.email ?? '',
          role: 'owner',
        })).catch(() => {})
      }
    }

    if (!resolvedId) {
      setWalletError('לא ניתן לאתחל ארנק — הרץ את supabase-complete-fix.sql ב-Supabase')
      return null
    }
    return resolvedId
  }, [user])

  // Stores, products and categories: what the add-voucher form suggests. Each list is applied as
  // it arrives, and one that fails leaves the list on screen (from the last visit) untouched.
  const fetchStores = useCallback(async (): Promise<QueryResult> => {
    const res = await runQuery(() => supabase.from('stores').select('id,name,logo_url,website').order('name').limit(500), { tries: 3 })
    if (res.data && user && activeUserIdRef.current === user.id) setStores(res.data)
    return res
  }, [user])

  const fetchCatalog = useCallback(async (wId: string) => {
    if (!user) return
    const isCurrent = () => activeUserIdRef.current === user.id
    setCatalogStatus('loading')
    const [storeRes, svRes, catRes] = await Promise.all([
      fetchStores(),
      runQuery(async () => {
        const res = await (supabase.from('super_vouchers').select('*').or(`wallet_id.eq.${wId},is_global.eq.true`).limit(100) as any)
        if (res.error?.code === '42703') {
          return supabase.from('super_vouchers').select('*').eq('wallet_id', wId).limit(100) as any
        }
        return res
      }, { ms: 15_000 }).then(r => { if (r.data && isCurrent()) setSuperVouchers(r.data); return r }),
      runQuery(() => supabase.from('categories').select('*').or(`wallet_id.eq.${wId},wallet_id.is.null`))
        .then(r => {
          if (r.data?.length > 0 && isCurrent()) setCategories([...DEFAULT_CATEGORIES, ...r.data.filter((c: any) => c.wallet_id === wId)])
          return r
        }),
    ])
    if (activeUserIdRef.current !== user.id) return
    const ok = !!storeRes.data && !!svRes.data
    writeMeta(user.id, {
      ...(storeRes.data ? { stores: storeRes.data } : {}),
      ...(svRes.data ? { superVouchers: svRes.data } : {}),
      ...(catRes.data ? { customCategories: catRes.data.filter((c: any) => c.wallet_id === wId) } : {}),
      ...(ok ? { catalogAt: Date.now() } : {}),
    })
    if (ok) catalogAtRef.current = Date.now()
    setCatalogStatus(ok ? 'ready' : 'error')
  }, [user, fetchStores])

  const loadData = useCallback(async (force: boolean) => {
    if (!user) {
      setLoading(false)
      return
    }

    // First load for this user: show what the device already has, so nothing waits for the network.
    // Only once — later on the state is newer than the cache.
    if (hydratedForRef.current !== user.id) {
      hydratedForRef.current = user.id
      loadFromCache(user.id)
      const meta = readMeta(user.id)
      if (meta.stores) setStores(meta.stores)
      if (meta.superVouchers) setSuperVouchers(meta.superVouchers)
      if (meta.customCategories) setCategories([...DEFAULT_CATEGORIES, ...meta.customCategories])
      if (meta.walletName) setWalletName(meta.walletName)
      catalogAtRef.current = meta.catalogAt ?? 0
      if (meta.catalogAt) setCatalogStatus('ready')
      if (meta.walletId) {
        // Known from the last visit; confirmed below without holding anything up
        walletIdRef.current = meta.walletId
        setWalletId(meta.walletId)
      }
    }
    setLoading(false)
    setWalletError(null)

    if (!navigator.onLine) return

    try {
      let wId = walletIdRef.current
      if (!wId) {
        void fetchStores() // needs no wallet, so a slow one doesn't hold up the store list
        wId = await resolveWallet()
        if (!wId) setCatalogStatus('error')
        if (!wId || activeUserIdRef.current !== user.id) return
        walletIdRef.current = wId
        setWalletId(wId)
        writeMeta(user.id, { walletId: wId })
        walletCheckedRef.current = true
      } else if (!walletCheckedRef.current) {
        walletCheckedRef.current = true
        const cachedId = wId
        void resolveWallet().then(id => {
          if (!id || id === cachedId || walletIdRef.current !== cachedId) return
          walletIdRef.current = id
          setWalletId(id)
          writeMeta(user.id, { walletId: id })
          void fetchCatalog(id)
        }).catch(() => { walletCheckedRef.current = false })
      }

      const nameFor = wId
      void runQuery(() => supabase.from('wallets').select('name').eq('id', nameFor).single()).then(({ data }) => {
        if (data?.name && activeUserIdRef.current === user.id) { setWalletName(data.name); writeMeta(user.id, { walletName: data.name }) }
      })
      if (force || Date.now() - catalogAtRef.current > CATALOG_TTL_MS) void fetchCatalog(wId)

      // ── Fetch vouchers shared with me by others ──
      void runQuery(() => supabase.rpc('get_vouchers_shared_with_me')).then(({ data }) => {
        if (data && activeUserIdRef.current === user.id) setSharedWithMe(normalizeVouchers(data))
      })

      const applyVouchers = async (vData: any[] | null, vErr: any) => {
        if (vData) {
          // With the changes the server doesn't have yet laid over its answer
          const rows = queue.overlay(normalizeVouchers(vData), rowToVoucher)
          const active = rows.filter((v) => !v.is_archived)
          const archived = rows.filter((v) => v.is_archived)
          setVouchers(active)
          setArchivedVouchers(archived)
          saveToCache(user.id, active, archived)

          // ── Fallback: if 0 results and no explicit error, also search by user_id ──
          // (catches pre-wallet-migration data where wallet_id was different)
          if (vData.length === 0 && !vErr) {
            const { data: byUserId } = await Promise.resolve(supabase
              .from(VOUCHERS_VIEW)
              .select('*')
              .eq('user_id', user.id)
              .order('is_archived', { ascending: true })
              .order('expiry_date', { ascending: true })
              .limit(1000)).catch(() => ({ data: null }))
            if (byUserId && byUserId.length > 0) {
              const rows2 = queue.overlay(normalizeVouchers(byUserId), rowToVoucher)
              const active2 = rows2.filter((v) => !v.is_archived)
              const archived2 = rows2.filter((v) => v.is_archived)
              setVouchers(active2)
              setArchivedVouchers(archived2)
              saveToCache(user.id, active2, archived2)
            }
          }
        } else if (vErr) {
          console.error('Vouchers fetch error:', vErr)
          setWalletError('שגיאה בטעינת שוברים: ' + (vErr.message || vErr.code || 'RLS') + ' — הרץ את supabase-complete-fix.sql')
        }
      }

      // NOTE: No wallet_id filter on vouchers — RLS (get_my_wallet_ids) returns
      // vouchers from ALL wallets the user is a member of (own + shared wallets).
      // Active vouchers ordered BEFORE archived, so if a user exceeds the cap it's
      // stale archived rows that drop off — never a spendable active voucher.
      let vRes: QueryResult
      let seq: number
      let round = 0
      do {
        seq = mutationSeqRef.current
        vRes = await runQuery(() => supabase.from(VOUCHERS_VIEW).select('*').order('is_archived', { ascending: true }).order('expiry_date', { ascending: true }).limit(1000))
        if (activeUserIdRef.current !== user.id) return
      } while (seq !== mutationSeqRef.current && ++round < 3)
      if (isNetworkError(vRes.error)) {
        // With vouchers already on screen a weak connection is not worth an error banner
        if (vouchersRef.current.length > 0) return
        throw new Error(translate('ctx.connection.slow'))
      }
      lastFetchAtRef.current = Date.now()
      await applyVouchers(vRes.data, vRes.error)
    } catch (err: any) {
      console.error('Fetch error:', err)
      // Stopped before the catalog was even requested: say so, which also schedules a retry
      if (!catalogAtRef.current && !walletIdRef.current) setCatalogStatus('error')
      setWalletError(translate('ctx.load.error', { msg: err?.message || translate('ctx.unknown') }))
    }
  }, [user, queue, loadFromCache, saveToCache, resolveWallet, fetchCatalog, fetchStores])

  // One load at a time: the start-up fetch, a pull-to-refresh and a save that needs the wallet
  // all share the request already on its way.
  const fetchData = useCallback((force = false): Promise<void> => {
    if (inFlightRef.current && inFlightRef.current.user === user && (!force || inFlightRef.current.force)) return inFlightRef.current.promise
    const promise = loadData(force).finally(() => {
      if (inFlightRef.current?.promise === promise) inFlightRef.current = null
      setAnsweredFor(user?.id ?? null)
    })
    inFlightRef.current = { promise, force, user }
    return promise
  }, [loadData, user])

  const reloadCatalog = useCallback(() => {
    if (walletIdRef.current) void fetchCatalog(walletIdRef.current)
    else void fetchData(true)
  }, [fetchCatalog, fetchData])

  // A store list that failed to load is tried again by itself, with growing pauses
  const catalogRetryRef = useRef(0)
  useEffect(() => {
    if (catalogStatus === 'ready') catalogRetryRef.current = 0
    if (catalogStatus !== 'error' || !user || !isOnline) return
    const delay = CATALOG_RETRY_MS[Math.min(catalogRetryRef.current++, CATALOG_RETRY_MS.length - 1)]
    const timer = setTimeout(reloadCatalog, delay)
    return () => clearTimeout(timer)
  }, [catalogStatus, user, isOnline, reloadCatalog])

  // Realtime misses whatever happened while the phone had the app suspended, so re-read the
  // vouchers on return — quietly, over what is already on screen.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || !user) return
      void queue.resume()
      if (Date.now() - lastFetchAtRef.current > FOREGROUND_REFRESH_MS) void fetchData()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [user, queue, fetchData])

  // Fetch a single voucher row from the view (decrypts code/cvv) and merge into state
  const mergeSingleVoucher = useCallback(async (id: string) => {
    if (!navigator.onLine || !user) return
    try {
      const { data: raw } = await supabase.from(VOUCHERS_VIEW).select('*').eq('id', id).single() as any
      if (!raw) return
      const data = queue.overlay([normalizeVoucher(raw)], rowToVoucher).find(v => v.id === id)
      if (!data) return
      if (data.is_archived) {
        setArchivedVouchers(prev => {
          const exists = prev.some((v: any) => v.id === id)
          const next = exists ? prev.map((v: any) => v.id === id ? data : v) : [...prev, data]
          return next
        })
        setVouchers(prev => prev.filter((v: any) => v.id !== id))
      } else {
        setVouchers(prev => {
          const exists = prev.some((v: any) => v.id === id)
          const next = exists ? prev.map((v: any) => v.id === id ? data : v) : [...prev, data]
          return next
        })
        setArchivedVouchers(prev => prev.filter((v: any) => v.id !== id))
      }
    } catch (err) {
      console.error('mergeSingleVoucher error:', err)
    }
  }, [user, queue])

  const syncToCloud = useCallback(() => queue.resume(), [queue])

  // How the queue talks to the server and reports back. Refreshed after every render.
  useEffect(() => {
    if (!user) { queueHandlersRef.current = null; return }
    const reason = (error: { message?: string; code?: string }) => isNetworkError(error) ? translate('ctx.save.slow') : error.message || translate('ctx.unknown')
    queueHandlersRef.current = {
      insert: async row => {
        const payload: Record<string, any> = { ...row, user_id: user.id }
        const send = async () => {
          if (!payload.wallet_id) {
            const wId = walletIdRef.current ?? await resolveWallet().catch(() => null)
            // Nothing is known to be wrong with the voucher itself, so this one waits
            if (!wId) return { data: null, error: { message: translate('ctx.connection.slow'), code: '503' } } as QueryResult
            walletIdRef.current = wId
            payload.wallet_id = wId
          }
          return runQuery(() => supabase.from(VOUCHERS_VIEW).insert(payload).select().single(), { ms: SAVE_TIMEOUT_MS, tries: 1 })
        }
        let res = await send()
        // A column this database doesn't have yet: save without it
        const column = /schema cache/.test(res.error?.message ?? '') && /column[s]?\s+"?'?(\w+)|'(\w+)' column/i.exec(res.error.message)
        if (column) {
          delete payload[column[1] ?? column[2]]
          res = await send()
        }
        // An RLS rejection usually means the wallet was deleted (e.g. admin reset): get the current one
        if (res.error?.code === '42501' || res.error?.message?.includes('row-level security')) {
          walletIdRef.current = null
          delete payload.wallet_id
          writeMeta(user.id, { walletId: undefined })
          res = await send()
          if (walletIdRef.current) setWalletId(walletIdRef.current)
        }
        return res
      },
      read: id => runQuery(() => supabase.from(VOUCHERS_VIEW).select('*').eq('id', id).maybeSingle(), { tries: 1 }),
      apply: op => {
        const change = op.type === 'update' ? op.data : { is_archived: op.type === 'archive' }
        return runQuery(
          () => op.type === 'delete'
            ? supabase.from('vouchers').delete().eq('id', op.id)
            // Update through the view so pgsodium re-encrypts code/cvv if they changed
            : supabase.from(VOUCHERS_VIEW).update(change).eq('id', op.id),
          { ms: SAVE_TIMEOUT_MS, tries: 1 },
        )
      },
      onAdded: raw => {
        const saved = normalizeVoucher(raw)
        // Realtime may have delivered the new row before the insert's own answer
        commitVoucherState(
          [...vouchersRef.current.filter(x => x.id !== saved.id), ...(saved.is_archived ? [] : [saved])],
          [...archivedVouchersRef.current.filter(x => x.id !== saved.id), ...(saved.is_archived ? [saved] : [])],
        )
        logAction('add', saved.store_name, saved.id, { amount: saved.amount, balance: saved.balance })
      },
      onApplied: op => {
        // A list requested before this change was written must not be laid over it
        mutationSeqRef.current++
        if (op.type === 'update' && op.logs) {
          for (const l of op.logs) logAction(l.action as ActivityLogEntry['action'], op.voucherName ?? '', op.id, l.details)
        } else if (op.voucherName && op.type !== 'update') {
          logAction(op.type, op.voucherName, op.type === 'delete' ? undefined : op.id, op.balance !== undefined ? { balance: op.balance } : {})
        } else if (op.voucherName && op.type === 'update') {
          // Queued by an older version, without its log entries
          logAction('balance' in op.data ? 'balance_update' : 'edit', op.voucherName, op.id, 'balance' in op.data ? { from: op.previousBalance, to: op.data.balance } : {})
        }
      },
      onRejected: (name, error, kind) => {
        toast.error(translate(kind === 'add' ? 'ctx.queue.add.rejected' : 'ctx.queue.change.rejected', { name, msg: reason(error) }), { duration: 10_000 })
        if (kind === 'change') void fetchData(true) // back to what the server has
      },
    }
  })

  // Auto-sync when coming back online
  useEffect(() => {
    if (!user) return
    const justCameOnline = isOnline && !prevIsOnlineRef.current
    prevIsOnlineRef.current = isOnline
    if (!justCameOnline) return
    ;(async () => {
      await syncToCloud()
      await fetchData()
    })().catch(console.error)
  }, [isOnline, user, fetchData, syncToCloud])

  useEffect(() => {
    if (user) {
      // Same account with updated details (name, email): nothing to throw away
      if (activeUserIdRef.current === user.id) return
      activeUserIdRef.current = user.id
      hydratedForRef.current = null
      walletCheckedRef.current = false
      catalogAtRef.current = 0
      setCatalogStatus('loading')
      // Reset all state before fetching for the new user to avoid showing stale data
      setVouchers([])
      setArchivedVouchers([])
      setSuperVouchers([])
      setCategories(DEFAULT_CATEGORIES)
      setStores([])
      setSharedWithMe([])
      setWalletId(null)
      walletIdRef.current = null
      queue.load(user.id) // before fetchData: the cached list is completed from it
      fetchData()
      void queue.resume()
    } else {
      activeUserIdRef.current = null
      queue.load(null)
      // Clear all cached voucher data from localStorage on logout to prevent data leakage
      try {
        Object.keys(localStorage)
          .filter(k => k.startsWith(CACHE_KEY_PREFIX))
          .forEach(k => localStorage.removeItem(k))
      } catch {}
      walletIdRef.current = null
      setVouchers([])
      setArchivedVouchers([])
      setSuperVouchers([])
      setCategories(DEFAULT_CATEGORIES)
      setStores([])
      setWalletId(null)
      setWalletName('ארנק השוברים שלי')
      setLoading(false)
    }
  }, [user, queue, fetchData])

  // Realtime subscription — smart single-row merge to avoid full re-fetches
  useEffect(() => {
    if (!walletId || !user) return
    const channel = supabase
      .channel(`wallet-${walletId}`)
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'vouchers',
        filter: `wallet_id=eq.${walletId}`,
      }, (payload: any) => {
        if (payload.new?.id) mergeSingleVoucher(payload.new.id)
      })
      .on('postgres_changes', {
        event: 'UPDATE',
        schema: 'public',
        table: 'vouchers',
        filter: `wallet_id=eq.${walletId}`,
      }, (payload: any) => {
        // Fetch from view so code/cvv are decrypted; don't use payload.new directly
        if (payload.new?.id) mergeSingleVoucher(payload.new.id)
      })
      .on('postgres_changes', {
        event: 'DELETE',
        schema: 'public',
        table: 'vouchers',
        filter: `wallet_id=eq.${walletId}`,
      }, (payload: any) => {
        const id = payload.old?.id
        if (!id) return
        setVouchers(prev => prev.filter((v: any) => v.id !== id))
        setArchivedVouchers(prev => prev.filter((v: any) => v.id !== id))
      })
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [walletId, user, mergeSingleVoucher])

  /**
   * Written to the device first and sent from the queue. Answers as soon as the server does, or
   * after a moment without one: the voucher is safe either way and keeps being sent until it is in.
   */
  async function addVoucher(v: NewVoucher): Promise<Voucher | null> {
    if (!user) throw new Error(translate('ctx.not.logged.in'))

    const row: VoucherRow = {
      ...v,
      id: v.id ?? crypto.randomUUID(),
      user_id: user.id,
      wallet_id: walletIdRef.current ?? undefined,
      super_voucher_id: findSuperVoucherByName(superVouchers, v.store_name)?.id,
    }
    // Remove undefined values to avoid sending null for columns that may not exist
    Object.keys(row).forEach(k => row[k] === undefined && delete row[k])

    const createdAt = new Date().toISOString()
    const local = rowToVoucher(row, createdAt)
    const answer = queue.add(row, createdAt)
    commitVoucherState([...vouchersRef.current.filter(x => x.id !== local.id), local], archivedVouchersRef.current)

    const outcome = await answer
    if (outcome.status === 'failed') {
      console.error('Add voucher error:', outcome.error)
      commitVoucherState(vouchersRef.current.filter(x => x.id !== local.id), archivedVouchersRef.current)
      throw new Error(isNetworkError(outcome.error) ? translate('ctx.save.slow') : outcome.error.message)
    }
    track('voucher_added', { store_name: local.store_name, amount: local.amount })
    phCapture('voucher_added', { store_name: local.store_name, amount: local.amount })
    return outcome.status === 'saved' && outcome.data ? normalizeVoucher(outcome.data) : local
  }

  async function updateVoucher(id: string, vData: Partial<Voucher>, storeUsed?: string | null) {
    const existing = [...vouchersRef.current, ...archivedVouchersRef.current].find(v => v.id === id)
    const updated = { ...vData, updated_at: new Date().toISOString() }
    // Apply optimistically through the ref-backed commit (works for a voucher in
    // either list; edits to an archived voucher used to be silently dropped).
    const applyPatch = (list: Voucher[]) => list.map(v => v.id === id ? { ...v, ...updated } : v)
    commitVoucherState(applyPatch(vouchersRef.current), applyPatch(archivedVouchersRef.current))

    if (queue.isPendingAdd(id)) {
      queue.patchAdd(id, updated)
      return
    }

    const logs: LogEntry[] = []
    if (existing) {
      const keys = Object.keys(vData)
      // A balance change ALWAYS gets its own balance_update entry (with the used
      // amount and the store), even when other fields were edited in the same
      // save — previously any multi-field save silently dropped the store and
      // logged the usage as a generic "edit".
      if ('balance' in vData && vData.balance !== existing.balance) {
        const from = existing.balance
        const to = vData.balance as number
        logs.push({ action: 'balance_update', details: { from, to, used: Math.max(0, from - to), ...(storeUsed ? { store_used: storeUsed } : {}) } })
      }
      const SENSITIVE = new Set(['code', 'cvv'])
      const changed: Record<string, unknown> = {}
      const exRec = existing as unknown as Record<string, unknown>
      const vdRec = vData as unknown as Record<string, unknown>
      keys
        .filter(k => !SENSITIVE.has(k) && k !== 'balance' && k !== 'updated_at')
        .filter(k => JSON.stringify(exRec[k]) !== JSON.stringify(vdRec[k]))
        .forEach(k => { changed[k] = { from: exRec[k], to: vdRec[k] } })
      if (Object.keys(changed).length > 0 || keys.some(k => SENSITIVE.has(k))) {
        if (keys.some(k => SENSITIVE.has(k))) changed['_sensitive_updated'] = true
        logs.push({ action: 'edit', details: changed })
      }
    }
    const op: PendingOp = { type: 'update', id, data: updated, voucherName: existing?.store_name, logs }

    // Changing a code (an edit, or re-encrypting the vault) is only done once the server has it:
    // the vault's key is replaced on the strength of this answer.
    const needsAnswer = 'code' in vData || 'cvv' in vData || 'is_e2ee' in vData
    let error: { message?: string; code?: string } | null | undefined
    if (needsAnswer && navigator.onLine) {
      if (queue.hasChanges(id)) await withTimeout(queue.kick(), 3000).catch(() => {})
      const undo = queue.supersede(id, Object.keys(updated))
      error = (await runQuery(() => supabase.from(VOUCHERS_VIEW).update(updated).eq('id', id), { ms: SAVE_TIMEOUT_MS })).error
      if (error) undo()
      else for (const l of logs) logAction(l.action as ActivityLogEntry['action'], existing?.store_name ?? '', id, l.details)
    } else {
      const outcome = await queue.submit(op)
      if (outcome.status === 'failed') error = outcome.error
    }
    if (error) {
      // Roll back the optimistic update — the UI must never show a value the
      // server rejected (the user would believe it was saved).
      if (existing) {
        const restore = (list: Voucher[]) => list.map(v => v.id === id ? existing : v)
        commitVoucherState(restore(vouchersRef.current), restore(archivedVouchersRef.current))
      }
      toast.error(translate(isNetworkError(error) ? 'ctx.save.slow' : 'ctx.update.failed'))
      throw new Error(error.message)
    }
  }

  async function deleteVoucher(id: string) {
    const target = [...vouchersRef.current, ...archivedVouchersRef.current].find(v => v.id === id)
    commitVoucherState(
      vouchersRef.current.filter(v => v.id !== id),
      archivedVouchersRef.current.filter(v => v.id !== id),
    )
    if (queue.isPendingAdd(id)) {
      queue.removeAdd(id)
    } else {
      if (!navigator.onLine) {
        if (!user) return
        queue.push({ type: 'delete', id, voucherName: target?.store_name, balance: target?.balance })
      } else {
        const { error } = await supabase.from('vouchers').delete().eq('id', id)
        if (error) {
          // Restore the voucher — it still exists on the server
          if (target) {
            if (target.is_archived) commitVoucherState(vouchersRef.current, [...archivedVouchersRef.current, target])
            else commitVoucherState([...vouchersRef.current, target], archivedVouchersRef.current)
          }
          toast.error(translate('ctx.delete.failed'))
          throw new Error(error.message)
        }
      }
    }
    if (target) logAction('delete', target.store_name, id, { balance: target.balance })
  }

  async function archiveVoucher(id: string, reason?: string) {
    const voucher = vouchersRef.current.find(v => v.id === id)
    if (!voucher) return
    const archiveReason = reason?.trim() || null
    const archived = { ...voucher, is_archived: true, archive_reason: archiveReason, updated_at: new Date().toISOString() }
    commitVoucherState(
      vouchersRef.current.filter(v => v.id !== id),
      [...archivedVouchersRef.current, archived],
    )
    if (queue.isPendingAdd(id)) {
      queue.patchAdd(id, { is_archived: true, archive_reason: archiveReason })
    } else {
      if (!navigator.onLine) {
        if (!user) return
        queue.push({ type: 'archive', id, voucherName: voucher.store_name, balance: voucher.balance })
      } else {
        const { error } = await supabase.from('vouchers').update({ is_archived: true, archive_reason: archiveReason }).eq('id', id)
        if (error) {
          commitVoucherState(
            [...vouchersRef.current, voucher],
            archivedVouchersRef.current.filter(v => v.id !== id),
          )
          toast.error(translate('ctx.update.failed'))
          throw new Error(error.message)
        }
      }
    }
    logAction('archive', voucher.store_name, id, { balance: voucher.balance, reason: archiveReason })
  }

  async function unarchiveVoucher(id: string) {
    const voucher = archivedVouchersRef.current.find(v => v.id === id)
    if (!voucher) return
    const unarchived = { ...voucher, is_archived: false, updated_at: new Date().toISOString() }
    commitVoucherState(
      [...vouchersRef.current, unarchived],
      archivedVouchersRef.current.filter(v => v.id !== id),
    )
    if (queue.isPendingAdd(id)) {
      queue.patchAdd(id, { is_archived: false })
    } else {
      if (!navigator.onLine) {
        if (!user) return
        queue.push({ type: 'unarchive', id, voucherName: voucher.store_name, balance: voucher.balance })
      } else {
        const { error } = await supabase.from('vouchers').update({ is_archived: false }).eq('id', id)
        if (error) {
          commitVoucherState(
            vouchersRef.current.filter(v => v.id !== id),
            [...archivedVouchersRef.current, voucher],
          )
          toast.error(translate('ctx.update.failed'))
          throw new Error(error.message)
        }
      }
    }
    logAction('unarchive', voucher.store_name, id)
  }

  async function archiveExpired() {
    // Use the SAME expiry definition as the UI count (getExpiryStatus, local
    // midnight) — the old `new Date(expiry) < now` treated a voucher expiring
    // TODAY as already expired and archived still-valid vouchers.
    const expired = vouchersRef.current.filter(v => getExpiryStatus(v.expiry_date) === 'expired')
    if (expired.length === 0) return
    const ids = expired.map(v => v.id)
    const serverIds = ids.filter(id => !queue.isPendingAdd(id))
    ids.filter(id => queue.isPendingAdd(id)).forEach(id => queue.patchAdd(id, { is_archived: true }))
    if (navigator.onLine && serverIds.length > 0) {
      const { error } = await supabase.from('vouchers').update({ is_archived: true }).in('id', serverIds)
      if (error) { toast.error(translate('ctx.update.failed')); throw new Error(error.message) }
    } else if (!navigator.onLine && user) {
      for (const v of expired) {
        if (queue.isPendingAdd(v.id)) continue
        queue.push({ type: 'archive', id: v.id, voucherName: v.store_name, balance: v.balance })
      }
    }
    commitVoucherState(
      vouchersRef.current.filter(v => !ids.includes(v.id)),
      [...archivedVouchersRef.current, ...expired.map(v => ({ ...v, is_archived: true }))],
    )
    for (const v of expired) {
      logAction('archive', v.store_name, v.id, { balance: v.balance })
    }
  }

  async function addStore(name: string): Promise<Store> {
    // Per-user stores: the RPC inserts the row owned by the calling user (or
    // returns an existing visible row with the same name), so one user's typos
    // no longer become suggestions for everyone. Falls back to the legacy
    // direct insert while supabase-user-stores.sql hasn't been applied yet.
    const { data, error } = await supabase.rpc('add_store', { p_name: name })
    if (!error && data) {
      const row = (Array.isArray(data) ? data[0] : data) as Store
      setStores(prev => (prev.some(s => s.id === row.id) ? prev : [...prev, row]))
      return row
    }
    if (error && /function|schema cache/i.test(error.message || '')) {
      const { data: legacy } = await supabase.from('stores').insert({ name }).select().single()
      if (legacy) {
        setStores(prev => [...prev, legacy])
        return legacy
      }
    }
    const fake: Store = { id: `local-${Date.now()}`, name }
    setStores(prev => [...prev, fake])
    return fake
  }

  // Admin-only writes go through SECURITY DEFINER RPCs (not a direct table
  // write) — the RPC checks profiles.is_admin server-side and is the only
  // path allowed to set is_global/catalog_product_key. `stores` itself is
  // never sent — a trigger recomputes it server-side from stores_manual (+
  // any linked catalog product) on every write, so it can't drift out of
  // sync, and the caller can never accidentally turn today's merged
  // display list into tomorrow's "manual" list by omission: stores_manual
  // defaults to an empty array, never to `.stores`.
  async function addSuperVoucher(sv: Omit<SuperVoucher, 'id' | 'wallet_id' | 'created_at' | 'updated_at'>) {
    if (!walletId) throw new Error(translate('ctx.not.logged.in'))
    const { data, error } = await supabase.rpc('admin_upsert_super_voucher', {
      p_id: null,
      p_wallet_id: walletId,
      p_name: sv.name,
      p_stores_manual: sv.stores_manual ?? [],
      p_balance_check_url: sv.balance_check_url ?? null,
      p_is_global: sv.is_global ?? false,
      p_description: sv.description ?? null,
    })
    if (error) { toast.error(translate('ctx.update.failed')); throw error }
    const row = (Array.isArray(data) ? data[0] : data) as SuperVoucher
    if (row) setSuperVouchers(prev => [...prev, row])
  }

  async function updateSuperVoucher(id: string, data: Partial<SuperVoucher>) {
    const { data: row, error } = await supabase.rpc('admin_upsert_super_voucher', {
      p_id: id,
      p_wallet_id: null,
      p_name: data.name,
      p_stores_manual: data.stores_manual ?? [],
      p_balance_check_url: data.balance_check_url ?? null,
      p_is_global: data.is_global,
      p_description: data.description ?? null,
    })
    if (error) { toast.error(translate('ctx.update.failed')); throw error }
    const updated = (Array.isArray(row) ? row[0] : row) as SuperVoucher
    if (updated) setSuperVouchers(prev => prev.map(sv => sv.id === id ? updated : sv))
  }

  async function deleteSuperVoucher(id: string) {
    const { error } = await supabase.rpc('admin_delete_super_voucher', { p_id: id })
    if (error) { toast.error(translate('ctx.update.failed')); throw error }
    setSuperVouchers(prev => prev.filter(sv => sv.id !== id))
  }

  async function previewCatalogLink(superVoucherId: string, productKey: string) {
    const { data, error } = await supabase.rpc('admin_preview_catalog_link', {
      p_super_voucher_id: superVoucherId,
      p_product_key: productKey,
    })
    if (error) { toast.error(translate('ctx.update.failed')); throw error }
    const row = Array.isArray(data) ? data[0] : data
    return row ?? null
  }

  async function linkCatalogProduct(superVoucherId: string, productKey: string, manualExtras: string[]) {
    const { data, error } = await supabase.rpc('admin_link_catalog_product', {
      p_super_voucher_id: superVoucherId,
      p_product_key: productKey,
      p_manual_extras: manualExtras,
    })
    if (error) { toast.error(translate('ctx.update.failed')); throw error }
    const row = (Array.isArray(data) ? data[0] : data) as SuperVoucher
    if (row) setSuperVouchers(prev => prev.map(sv => sv.id === superVoucherId ? row : sv))
  }

  async function unlinkCatalogProduct(superVoucherId: string) {
    const { data, error } = await supabase.rpc('admin_unlink_catalog_product', {
      p_super_voucher_id: superVoucherId,
    })
    if (error) { toast.error(translate('ctx.update.failed')); throw error }
    const row = (Array.isArray(data) ? data[0] : data) as SuperVoucher
    if (row) setSuperVouchers(prev => prev.map(sv => sv.id === superVoucherId ? row : sv))
  }

  async function addCategory(name: string, emoji = '🏷️') {
    if (!walletId) return
    // id is a UUID column with a DB default — sending a client-made "cat-…" id
    // failed the insert silently, so custom categories vanished on reload.
    const { data, error } = await supabase
      .from('categories')
      .insert({ name, emoji, wallet_id: walletId })
      .select()
      .single()
    if (error || !data) {
      toast.error(translate('ctx.category.add.error'))
      throw new Error(error?.message || 'category insert failed')
    }
    setCategories(prev => [...prev, data as Category])
  }

  async function inviteMember(email: string): Promise<'added' | 'not_found'> {
    if (!walletId) return 'not_found'
    const { data: rows } = await supabase.rpc('find_profile_by_email', { search_email: email })
    const profile = rows?.[0]
    if (!profile) return 'not_found'
    const { error } = await supabase.from('wallet_members').insert({
      wallet_id: walletId,
      user_id: profile.id,
      email,
      role: 'member',
    })
    if (error && error.code !== '23505') throw error
    sendInviteEmail({
      to_email: email,
      to_name: (profile as any).name || email,
      from_name: user?.email || 'מישהו',
      wallet_name: walletName,
    }).catch(() => {})
    return 'added'
  }

  async function removeMember(userId: string) {
    if (!walletId) return
    await supabase.from('wallet_members').delete().eq('wallet_id', walletId).eq('user_id', userId)
  }

  async function shareVoucherWithUser(voucherId: string, email: string): Promise<'shared' | 'already_shared' | 'not_found'> {
    assertNotGuest()
    const { data, error } = await supabase.rpc('share_voucher_with_email', {
      p_voucher_id: voucherId,
      p_email: email,
    })
    if (error) throw error
    const result = data as 'shared' | 'already_shared' | 'not_found'
    if (result === 'shared') {
      const voucher = vouchersRef.current.find(v => v.id === voucherId)
      setVouchers(prev => prev.map(v => v.id === voucherId ? { ...v, is_shared: true } : v))
      supabase.from('vouchers').update({ is_shared: true }).eq('id', voucherId).then(() => {})
      logAction('share_email', voucher?.store_name ?? 'שובר', voucherId, { recipient: email })
    }
    return result
  }

  async function getVoucherShares(voucherId: string): Promise<VoucherShare[]> {
    const { data } = await supabase.rpc('get_voucher_shares', { p_voucher_id: voucherId })
    return (data || []) as VoucherShare[]
  }

  async function unshareVoucher(voucherId: string, email: string) {
    await supabase.rpc('unshare_voucher', { p_voucher_id: voucherId, p_email: email })
    setSharedWithMe(prev => prev.filter(v => v.id !== voucherId))
    const voucher = vouchersRef.current.find(v => v.id === voucherId)
    logAction('unshare_email', voucher?.store_name ?? 'שובר', voucherId, { recipient: email })
    // If no more shares remain, clear the is_shared flag
    const remaining = await getVoucherShares(voucherId)
    if (remaining.length === 0) {
      setVouchers(prev => prev.map(v => v.id === voucherId ? { ...v, is_shared: false } : v))
      supabase.from('vouchers').update({ is_shared: false }).eq('id', voucherId).then(() => {})
    }
  }

  async function updateSharedVoucherBalance(voucherId: string, newBalance: number, storeUsed?: string | null) {
    const { error } = await supabase.rpc('update_shared_voucher_balance', {
      p_voucher_id: voucherId,
      p_new_balance: newBalance,
      ...(storeUsed ? { p_store_used: storeUsed } : {}),
    })
    if (error) throw error
    setSharedWithMe(prev => prev.map(v => v.id === voucherId ? { ...v, balance: newBalance } : v))
    // No client-side log entry: update_shared_voucher_balance now writes both the
    // owner's and the partner's activity_log rows server-side, with actor
    // attribution and the used amount. (The old client entry was also wrongly
    // labelled gift_balance_update for what is a share, not a gift.)
  }

  async function updateWalletName(name: string) {
    if (!walletId) return
    await supabase.from('wallets').update({ name }).eq('id', walletId)
    setWalletName(name)
  }

  async function refreshVouchers() {
    await fetchData(true)
  }

  // A guest-data merge finishes right AFTER a login's initial fetch — reload so
  // the merged vouchers appear without a manual refresh. The ref keeps the
  // LATEST closure: user and wallet change during the very login that fires this.
  const mergeRefreshRef = useRef<() => void>(() => {})
  mergeRefreshRef.current = () => { refreshVouchers().catch(() => {}) }
  useEffect(() => {
    const onMerge = () => mergeRefreshRef.current()
    window.addEventListener('gs-merge-completed', onMerge)
    return () => window.removeEventListener('gs-merge-completed', onMerge)
  }, [])

  // Sharing/gifting reach OTHER people — they need a real identity behind them.
  // One centralized gate (instead of scattered per-screen checks): guests get a
  // clear "connect an account first" error.
  function assertNotGuest() {
    if (user?.is_anonymous) {
      toast.error(translate('guest.requires.account'), { duration: 6000 })
      throw new Error('guest_account')
    }
  }

  async function createShareToken(voucherId: string, expiresInDays?: number, codeOverride?: string): Promise<string> {
    if (!user) throw new Error(translate('ctx.not.logged.in'))
    assertNotGuest()
    const token = Array.from(crypto.getRandomValues(new Uint8Array(24)))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('')
    const expires_at = expiresInDays
      ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000).toISOString()
      : null
    const row: Record<string, unknown> = {
      token,
      voucher_id: voucherId,
      created_by: user.id,
      expires_at,
    }
    if (codeOverride) row.code_override = codeOverride
    const { error } = await supabase.from('shared_voucher_tokens').insert(row)
    if (error) {
      if (error.code === '42P01' || error.message?.includes('schema cache')) throw new Error('TABLE_MISSING')
      throw new Error(error.message)
    }
    // Mark voucher as shared so it appears in the "shared" filter tab
    const voucher = vouchersRef.current.find(v => v.id === voucherId)
    if (voucher && !voucher.is_shared) {
      setVouchers(prev => prev.map(v => v.id === voucherId ? { ...v, is_shared: true } : v))
      supabase.from('vouchers').update({ is_shared: true }).eq('id', voucherId).then(() => {})
    }
    logAction('share_link', voucher?.store_name ?? 'שובר', voucherId, {
      expires_in_days: expiresInDays ?? null,
    })
    return token
  }

  async function deleteShareToken(token: string) {
    const { data } = await supabase
      .from('shared_voucher_tokens')
      .select('voucher_id')
      .eq('token', token)
      .maybeSingle()
    await supabase.from('shared_voucher_tokens').delete().eq('token', token)
    const voucher = vouchersRef.current.find(v => v.id === data?.voucher_id)
    logAction('share_link_deleted', voucher?.store_name ?? 'שובר', data?.voucher_id ?? undefined)
  }

  async function getShareTokens(voucherId: string) {
    const { data } = await supabase
      .from('shared_voucher_tokens')
      .select('token, expires_at, view_count, created_at')
      .eq('voucher_id', voucherId)
      .order('created_at', { ascending: false })
    return data || []
  }

  async function getActivityLog(limit = 100): Promise<ActivityLogEntry[]> {
    const { data } = await supabase
      .from('activity_log')
      .select('id, action, voucher_id, voucher_name, details, created_at')
      .eq('user_id', user?.id ?? '')
      .order('created_at', { ascending: false })
      .limit(limit)
    return (data || []) as ActivityLogEntry[]
  }

  async function getVoucherActivityLog(voucherId: string): Promise<ActivityLogEntry[]> {
    const { data } = await supabase
      .from('activity_log')
      .select('id, action, voucher_id, voucher_name, details, created_at')
      .eq('user_id', user?.id ?? '')
      .eq('voucher_id', voucherId)
      .order('created_at', { ascending: true })
    return (data || []) as ActivityLogEntry[]
  }

  // ── Gift sending ────────────────────────────────────────────────────────────

  async function createGift(voucherId: string, recipientEmail: string | null, message: string, sendAt: Date, codeOverride?: string, cvvOverride?: string): Promise<string | null> {
    if (!user) return null
    assertNotGuest()
    const token = Array.from(crypto.getRandomValues(new Uint8Array(24)))
      .map(b => b.toString(16).padStart(2, '0')).join('')
    // Only pass send_at for scheduled (future) gifts; immediate gifts use the DB's DEFAULT NOW()
    // to avoid client/server clock skew causing the gift link to be inaccessible.
    const isScheduled = sendAt.getTime() > Date.now() + 30_000
    const { error } = await supabase.from('voucher_gifts').insert({
      voucher_id: voucherId,
      sender_user_id: user.id,
      sender_name: user.user_metadata?.name || user.email || '',
      // Use empty string fallback so NOT NULL constraint doesn't block link-only gifts
      recipient_email: recipientEmail || '',
      message: message || null,
      token,
      // E2EE vouchers: the vault-decrypted code AND cvv travel on the gift row,
      // mirroring shared_voucher_tokens.code_override. Without them the recipient
      // would receive ciphertext encrypted with the sender's key — unusable.
      ...(codeOverride ? { code_override: codeOverride } : {}),
      ...(cvvOverride ? { cvv_override: cvvOverride } : {}),
      ...(isScheduled ? { send_at: sendAt.toISOString() } : {}),
    })
    if (error) { console.error('createGift error:', error); return null }

    // Log the gift action
    const voucherName = [...vouchers, ...archivedVouchers].find(v => v.id === voucherId)?.store_name || ''
    if (recipientEmail) {
      logAction('gift_sent', voucherName, voucherId, { recipient: recipientEmail, message: message || undefined })
    } else {
      logAction('gift_link', voucherName, voucherId, { message: message || undefined })
    }
    return token
  }

  async function cancelGift(giftId: string): Promise<void> {
    const { data } = await supabase
      .from('voucher_gifts')
      .select('voucher_id, recipient_email')
      .eq('id', giftId)
      .maybeSingle()
    await supabase.from('voucher_gifts').delete().eq('id', giftId)
    const voucher = vouchersRef.current.find(v => v.id === data?.voucher_id)
    logAction('gift_cancelled', voucher?.store_name ?? 'שובר', data?.voucher_id ?? undefined, {
      ...(data?.recipient_email ? { recipient: data.recipient_email } : {}),
    })
  }

  async function getPendingGifts(voucherId: string): Promise<PendingGift[]> {
    const { data } = await supabase
      .from('voucher_gifts')
      .select('id, recipient_email, message, send_at, email_sent_at, created_at')
      .eq('voucher_id', voucherId)
      .is('claimed_at', null)
      .order('created_at', { ascending: false })
    return data ?? []
  }

  return (
    <VoucherContext.Provider value={{
      vouchers, archivedVouchers, superVouchers, categories, stores, sharedWithMe,
      walletId, walletName, walletError, loading, catalogStatus, reloadCatalog, isOnline,
      pendingOpsCount: queuedCount,
      addVoucher, updateVoucher, deleteVoucher, archiveVoucher, unarchiveVoucher,
      archiveExpired, syncToCloud, addStore, addSuperVoucher, updateSuperVoucher,
      deleteSuperVoucher, previewCatalogLink, linkCatalogProduct, unlinkCatalogProduct,
      addCategory, inviteMember, removeMember,
      updateWalletName, refreshVouchers, createShareToken, deleteShareToken, getShareTokens,
      shareVoucherWithUser, getVoucherShares, unshareVoucher, updateSharedVoucherBalance,
      getActivityLog, getVoucherActivityLog, logAction,
      createGift, cancelGift, getPendingGifts,
    }}>
      {children}
    </VoucherContext.Provider>
  )
}

export function useVouchers() {
  const ctx = useContext(VoucherContext)
  if (!ctx) throw new Error('useVouchers must be used within VoucherProvider')
  return ctx
}
