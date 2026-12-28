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
const PENDING_OPS_KEY_PREFIX = 'pending_ops_'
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

type PendingOp =
  | { type: 'update'; id: string; data: Partial<Voucher>; storeUsed?: string | null; voucherName?: string; previousBalance?: number }
  | { type: 'delete'; id: string; voucherName?: string; balance?: number }
  | { type: 'archive'; id: string; voucherName?: string; balance?: number }
  | { type: 'unarchive'; id: string; voucherName?: string; balance?: number }

type QueryResult = { data: any; error?: any }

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
  const [pendingOps, setPendingOps] = useState<PendingOp[]>([])
  const pendingOpsRef = useRef<PendingOp[]>([])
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
    // voucher_id is a UUID column — offline "local-…" ids would make the whole
    // insert silently fail, which is how entries used to go missing.
    const safeVoucherId = voucherId && !voucherId.startsWith('local-') ? voucherId : null
    // Fire and forget — don't block the main operation on logging
    Promise.resolve(supabase.from('activity_log').insert({
      user_id: user.id,
      wallet_id: walletIdRef.current,
      action,
      voucher_id: safeVoucherId,
      voucher_name: voucherName,
      details,
    })).then(() => {}).catch(() => {})
  }, [user])

  const loadFromCache = useCallback((userId: string) => {
    try {
      const cached = localStorage.getItem(CACHE_KEY_PREFIX + userId)
      if (cached) {
        const data = JSON.parse(cached)
        setVouchers(normalizeVouchers(data.active))
        setArchivedVouchers(normalizeVouchers(data.archived))
      }
    } catch {}
  }, [])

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

  const loadPendingOps = useCallback((userId: string) => {
    try {
      const saved = localStorage.getItem(PENDING_OPS_KEY_PREFIX + userId)
      if (saved) {
        const ops: PendingOp[] = JSON.parse(saved)
        pendingOpsRef.current = ops
        setPendingOps(ops)
      }
    } catch {}
  }, [])

  const savePendingOps = useCallback((userId: string, ops: PendingOp[]) => {
    try {
      localStorage.setItem(PENDING_OPS_KEY_PREFIX + userId, JSON.stringify(ops))
    } catch {}
  }, [])

  const enqueuePendingOp = useCallback((op: PendingOp, userId: string) => {
    const newOps = [...pendingOpsRef.current, op]
    pendingOpsRef.current = newOps
    setPendingOps(newOps)
    savePendingOps(userId, newOps)
  }, [savePendingOps])

  const flushPendingOps = useCallback(async (userId: string) => {
    const ops = [...pendingOpsRef.current]
    if (ops.length === 0) return
    const failed: PendingOp[] = []
    for (const op of ops) {
      try {
        // supabase-js RESOLVES with { error } instead of throwing, so a rejected
        // write used to look like success and get dropped from the queue. Inspect
        // the returned error and re-queue on failure so offline edits survive a
        // transient reconnect error instead of vanishing.
        let opError: unknown = null
        if (op.type === 'update') {
          opError = (await supabase.from(VOUCHERS_VIEW).update(op.data).eq('id', op.id)).error
        } else if (op.type === 'delete') {
          opError = (await supabase.from('vouchers').delete().eq('id', op.id)).error
        } else if (op.type === 'archive') {
          opError = (await supabase.from('vouchers').update({ is_archived: true }).eq('id', op.id)).error
        } else if (op.type === 'unarchive') {
          opError = (await supabase.from('vouchers').update({ is_archived: false }).eq('id', op.id)).error
        }
        if (opError) { failed.push(op); continue }
        // Log the action to activity_log now that we're online
        if (op.voucherName) {
          let action: ActivityLogEntry['action']
          const details: Record<string, any> = {}
          if (op.type === 'update') {
            const keys = Object.keys(op.data).filter(k => k !== 'updated_at')
            if (keys.includes('balance')) {
              action = 'balance_update'
              // previousBalance can be unknown when the voucher wasn't in local
              // state at enqueue time — record what we DO know instead of writing
              // an entry the renderers show as empty.
              if (op.previousBalance !== undefined) {
                details.from = op.previousBalance
                details.used = Math.max(0, (op.previousBalance ?? 0) - (op.data.balance ?? 0))
              }
              details.to = op.data.balance
              if (op.storeUsed) details.store_used = op.storeUsed
            } else {
              action = 'edit'
              const SENSITIVE = new Set(['code', 'cvv'])
              keys.filter(k => !SENSITIVE.has(k)).forEach(k => { details[k] = { to: (op.data as any)[k] } })
              if (keys.some(k => SENSITIVE.has(k))) details['_sensitive_updated'] = true
            }
          } else {
            action = op.type
            if ((op as any).balance !== undefined) details.balance = (op as any).balance
          }
          void Promise.resolve(supabase.from('activity_log').insert({
            user_id: userId,
            wallet_id: walletIdRef.current,
            action,
            voucher_id: op.id.startsWith('local-') ? null : op.id,
            voucher_name: op.voucherName,
            details,
          })).then(() => {}).catch(() => {})
        }
      } catch {
        failed.push(op)
      }
    }
    pendingOpsRef.current = failed
    setPendingOps(failed)
    savePendingOps(userId, failed)
  }, [savePendingOps])

  // Asks the server which wallet this user owns, creating one for a brand-new account.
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
  const fetchCatalog = useCallback(async (wId: string) => {
    if (!user) return
    const isCurrent = () => activeUserIdRef.current === user.id
    setCatalogStatus('loading')
    const [storeRes, svRes, catRes] = await Promise.all([
      runQuery(() => supabase.from('stores').select('id,name,logo_url,website').order('name').limit(500), { tries: 3 })
        .then(r => { if (r.data && isCurrent()) setStores(r.data); return r }),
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
  }, [user])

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
        wId = await resolveWallet()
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
          const rows = normalizeVouchers(vData)
          const active = rows.filter((v) => !v.is_archived)
          const archived = rows.filter((v) => v.is_archived)
          // Preserve any local (offline-created) vouchers that haven't been synced yet
          setVouchers(prev => {
            const localUnsynced = prev.filter(v => v.id.startsWith('local-'))
            return [...active, ...localUnsynced]
          })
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
              const rows2 = normalizeVouchers(byUserId)
              const active2 = rows2.filter((v) => !v.is_archived)
              const archived2 = rows2.filter((v) => v.is_archived)
              setVouchers(prev => {
                const localUnsynced = prev.filter(v => v.id.startsWith('local-'))
                return [...active2, ...localUnsynced]
              })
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
      setWalletError(translate('ctx.load.error', { msg: err?.message || translate('ctx.unknown') }))
    }
  }, [user, loadFromCache, saveToCache, resolveWallet, fetchCatalog])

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

  // Realtime misses whatever happened while the phone had the app suspended, so re-read the
  // vouchers on return — quietly, over what is already on screen.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || !user) return
      if (Date.now() - lastFetchAtRef.current > FOREGROUND_REFRESH_MS) void fetchData()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [user, fetchData])

  // Fetch a single voucher row from the view (decrypts code/cvv) and merge into state
  const mergeSingleVoucher = useCallback(async (id: string) => {
    if (!navigator.onLine || !user) return
    try {
      const { data: raw } = await supabase.from(VOUCHERS_VIEW).select('*').eq('id', id).single() as any
      if (!raw) return
      const data = normalizeVoucher(raw)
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
  }, [user])

  const syncToCloud = useCallback(async () => {
    if (!user || !walletIdRef.current) return
    // Read from ref to get the post-fetchData vouchers, not a stale closure snapshot
    const localVouchers = vouchersRef.current.filter(v => v.id.startsWith('local-'))
    for (const v of localVouchers) {
      const { id, ...rest } = v
      const { data: raw } = await supabase.from(VOUCHERS_VIEW).insert({ ...rest, user_id: user.id, wallet_id: walletIdRef.current }).select().single()
      if (raw) {
        const data = normalizeVoucher(raw)
        setVouchers(prev => prev.map(pv => pv.id === id ? data : pv))
        logAction('add', data.store_name, data.id, { amount: data.amount, balance: data.balance })
      }
    }
  }, [user, logAction])

  // Auto-sync when coming back online
  useEffect(() => {
    if (!user) return
    const justCameOnline = isOnline && !prevIsOnlineRef.current
    prevIsOnlineRef.current = isOnline
    if (!justCameOnline) return
    ;(async () => {
      // fetchData first: sets walletIdRef.current (needed by syncToCloud) and preserves local vouchers in state
      await fetchData()
      await syncToCloud()
      await flushPendingOps(user.id)
      fetchData()
    })().catch(console.error)
  }, [isOnline, user, fetchData, syncToCloud, flushPendingOps])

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
      loadPendingOps(user.id)
      fetchData()
    } else {
      activeUserIdRef.current = null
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
  }, [user, fetchData])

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

  async function addVoucher(v: NewVoucher): Promise<Voucher | null> {
    if (!user) throw new Error(translate('ctx.not.logged.in'))

    // Offline: create a local voucher that will sync when back online
    if (!navigator.onLine) {
      const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const localVoucher: Voucher = {
        ...(v as any),
        id: localId,
        user_id: user.id,
        wallet_id: walletIdRef.current || 'local',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }
      commitVoucherState([...vouchersRef.current, localVoucher], archivedVouchersRef.current)
      return localVoucher
    }

    // If walletId not loaded yet, try to get it now
    let wId = walletId ?? walletIdRef.current
    if (!wId) {
      await fetchData()
      wId = walletIdRef.current
      if (!wId) throw new Error(translate('ctx.save.slow'))
    }

    // Check for super voucher match
    let superVoucherId: string | undefined
    const matchingSV = findSuperVoucherByName(superVouchers, v.store_name)
    if (matchingSV) superVoucherId = matchingSV.id

    const payload: Record<string, any> = {
      ...v,
      user_id: user.id,
      wallet_id: wId,
      super_voucher_id: superVoucherId,
    }
    // Remove undefined values to avoid sending null for columns that may not exist
    Object.keys(payload).forEach(k => payload[k] === undefined && delete payload[k])

    const insert = () => runQuery(
      () => supabase.from(VOUCHERS_VIEW).insert(payload).select().single(),
      // Without an id of its own a repeated insert could write the voucher twice
      { ms: SAVE_TIMEOUT_MS, tries: payload.id ? 2 : 1 },
    )
    let { data, error } = await insert()

    // If schema cache error for a specific column, retry without it
    if (error?.message?.includes("column") && error.message.includes("schema cache")) {
      const colMatch = error.message.match(/column[s]?\s+"?(\w+)"?/i)
      if (colMatch) {
        delete payload[colMatch[1]]
        ;({ data, error } = await insert())
      }
    }

    // The id already exists: an earlier attempt did get through and only its answer was lost.
    // Write what the form holds now over that row.
    if (error?.code === '23505' && payload.id) {
      const { id, ...rest } = payload
      const existing = await runQuery(
        () => supabase.from(VOUCHERS_VIEW).update(rest).eq('id', id).select().maybeSingle(),
        { ms: SAVE_TIMEOUT_MS },
      )
      if (existing.data) { data = existing.data; error = null }
    }

    if (error) {
      console.error('Add voucher error:', error)
      // RLS rejection usually means the wallet was deleted (e.g. admin reset).
      // Clear wallet state so fetchData() re-creates it on next attempt.
      if (error.code === '42501' || error.message?.includes('row-level security')) {
        walletIdRef.current = null
        setWalletId(null)
        writeMeta(user.id, { walletId: undefined })
        void fetchData(true)
        throw new Error(translate('ctx.wallet.reset.retry'))
      }
      if (isNetworkError(error)) throw new Error(translate('ctx.save.slow'))
      throw new Error(error.message)
    }

    const saved = normalizeVoucher(data)
    // Realtime may have delivered the new row before the insert's own answer
    commitVoucherState([...vouchersRef.current.filter(x => x.id !== saved.id), saved], archivedVouchersRef.current)
    logAction('add', saved.store_name, saved.id, { amount: saved.amount, balance: saved.balance })
    track('voucher_added', { store_name: saved.store_name, amount: saved.amount })
    phCapture('voucher_added', { store_name: saved.store_name, amount: saved.amount })
    return saved
  }

  async function updateVoucher(id: string, vData: Partial<Voucher>, storeUsed?: string | null) {
    const existing = [...vouchersRef.current, ...archivedVouchersRef.current].find(v => v.id === id)
    const updated = { ...vData, updated_at: new Date().toISOString() }
    // Apply optimistically through the ref-backed commit (works for a voucher in
    // either list; edits to an archived voucher used to be silently dropped).
    const applyPatch = (list: Voucher[]) => list.map(v => v.id === id ? { ...v, ...updated } : v)
    commitVoucherState(applyPatch(vouchersRef.current), applyPatch(archivedVouchersRef.current))

    if (!id.startsWith('local-')) {
      if (!navigator.onLine) {
        if (!user) return
        // Queue for later sync — optimistic update already applied above
        enqueuePendingOp({ type: 'update', id, data: updated, storeUsed, voucherName: existing?.store_name, previousBalance: existing?.balance }, user.id)
      } else {
        // Update through the view so pgsodium re-encrypts code/cvv if they changed
        const { error } = await runQuery(() => supabase.from(VOUCHERS_VIEW).update(updated).eq('id', id), { ms: SAVE_TIMEOUT_MS })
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
    }

    if (existing) {
      const keys = Object.keys(vData)
      // A balance change ALWAYS gets its own balance_update entry (with the used
      // amount and the store), even when other fields were edited in the same
      // save — previously any multi-field save silently dropped the store and
      // logged the usage as a generic "edit".
      const balanceChanged = 'balance' in vData && vData.balance !== existing.balance
      if (balanceChanged) {
        const from = existing.balance
        const to = vData.balance as number
        logAction('balance_update', existing.store_name, id, {
          from, to,
          used: Math.max(0, from - to),
          ...(storeUsed ? { store_used: storeUsed } : {}),
        })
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
        logAction('edit', existing.store_name, id, changed)
      }
    }
  }

  async function deleteVoucher(id: string) {
    const target = [...vouchersRef.current, ...archivedVouchersRef.current].find(v => v.id === id)
    commitVoucherState(
      vouchersRef.current.filter(v => v.id !== id),
      archivedVouchersRef.current.filter(v => v.id !== id),
    )
    if (!id.startsWith('local-')) {
      if (!navigator.onLine) {
        if (!user) return
        enqueuePendingOp({ type: 'delete', id, voucherName: target?.store_name, balance: target?.balance }, user.id)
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
    if (!id.startsWith('local-')) {
      if (!navigator.onLine) {
        if (!user) return
        enqueuePendingOp({ type: 'archive', id, voucherName: voucher.store_name, balance: voucher.balance }, user.id)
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
    if (!id.startsWith('local-')) {
      if (!navigator.onLine) {
        if (!user) return
        enqueuePendingOp({ type: 'unarchive', id, voucherName: voucher.store_name, balance: voucher.balance }, user.id)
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
    const serverIds = ids.filter(id => !id.startsWith('local-'))
    if (navigator.onLine && serverIds.length > 0) {
      const { error } = await supabase.from('vouchers').update({ is_archived: true }).in('id', serverIds)
      if (error) { toast.error(translate('ctx.update.failed')); throw new Error(error.message) }
    } else if (!navigator.onLine && user) {
      for (const v of expired) {
        if (v.id.startsWith('local-')) continue
        enqueuePendingOp({ type: 'archive', id: v.id, voucherName: v.store_name, balance: v.balance }, user.id)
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
      pendingOpsCount: pendingOps.length + vouchers.filter(v => v.id.startsWith('local-')).length,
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
