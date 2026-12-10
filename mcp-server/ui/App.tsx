import type { App as McpApp, McpUiHostContext } from '@modelcontextprotocol/ext-apps'
import { useApp } from '@modelcontextprotocol/ext-apps/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { expiryLabel, formatDate, formatMoney, initials, type ExpiryStatus } from './format'
import {
  availableDoors, decryptSecret, unlockWithPassword, unlockWithRecovery,
  type VaultBundle,
} from './vault'

// ── Types of what the server sends (structuredContent) ─────────────────────────
interface Card {
  id: string; store_name: string; item_name: string | null
  amount: number; balance: number
  expiry_date: string | null; days_left: number | null; expiry_status: ExpiryStatus
  is_archived: boolean; archive_reason: string | null
  is_shared: boolean; is_locked: boolean; is_e2ee: boolean
  code_hint: string | null
}
interface ListData {
  vouchers: Card[]; matched: number
  summary: { active_count: number; expiring_soon_count: number; expired_count: number; archived_count: number; active_balance: number }
  query: { filter: Filter; sort_by: Sort; descending: boolean; search: string; limit: number }
  app_url: string | null
}
type Filter = 'active' | 'expiring_soon' | 'archived' | 'all'
type Sort = 'expiry' | 'balance'

interface Revealed { code: string | null; cvv: string | null }
type RevealState = { status: 'loading' } | { status: 'error'; message: string } | ({ status: 'shown' } & Revealed)

const FILTERS: Array<[Filter, string]> = [['active', 'פעילים'], ['expiring_soon', 'פג בקרוב'], ['archived', 'ארכיון'], ['all', 'הכל']]
const SECRET_VISIBLE_MS = 30_000
const IDLE_LOCK_MS = 10 * 60_000

export function App() {
  const [data, setData] = useState<ListData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [hostPatch, setHostPatch] = useState<McpUiHostContext | undefined>()

  const { app, error: connectError } = useApp({
    appInfo: { name: 'GiftSmart Wallet', version: '0.1.0' },
    capabilities: {},
    onAppCreated: (a) => {
      a.ontoolresult = (result) => {
        if (result.isError) {
          setError(result.content?.find(c => c.type === 'text')?.text ?? 'שגיאה בטעינת הארנק')
          return
        }
        const sc = result.structuredContent as ListData | undefined
        if (sc?.vouchers) { setData(sc); setError(null) }
      }
      a.onhostcontextchanged = (p) => setHostPatch(prev => ({ ...prev, ...p }))
      a.onerror = () => { /* never log: errors may carry payloads */ }
    },
  })

  // Initial context from the handshake, overlaid with any later change notifications.
  const host: McpUiHostContext | undefined = app ? { ...app.getHostContext(), ...hostPatch } : hostPatch
  useEffect(() => { document.documentElement.dataset.theme = host?.theme === 'dark' ? 'dark' : 'light' }, [host?.theme])

  const inset = host?.safeAreaInsets
  const style = inset ? { paddingTop: 12 + inset.top, paddingRight: 12 + inset.right, paddingBottom: 12 + inset.bottom, paddingLeft: 12 + inset.left } : undefined

  if (connectError) return <div className="wrap"><div className="error">לא ניתן להתחבר לממשק: {connectError.message}</div></div>
  if (!app) return <div className="wrap" style={style}><Skeleton /></div>
  return <Wallet app={app} data={data} setData={setData} error={error} setError={setError} busy={busy} setBusy={setBusy} style={style} />
}

function Skeleton() {
  return <div className="list"><div className="skeleton" /><div className="skeleton" /><div className="skeleton" /></div>
}

interface WalletProps {
  app: McpApp
  data: ListData | null
  setData: (d: ListData) => void
  error: string | null
  setError: (e: string | null) => void
  busy: boolean
  setBusy: (b: boolean) => void
  style?: React.CSSProperties
}

function Wallet({ app, data, setData, error, setError, busy, setBusy, style }: WalletProps) {
  const [filter, setFilter] = useState<Filter>('active')
  const [sort, setSort] = useState<Sort>('expiry')
  const [search, setSearch] = useState('')
  const [revealed, setRevealed] = useState<Record<string, RevealState>>({})
  const [sheet, setSheet] = useState(false)
  const [pendingReveal, setPendingReveal] = useState<string | null>(null)
  const [unlocked, setUnlocked] = useState(false)

  // The vault key lives only here (memory), never in state that gets serialised, stored or logged.
  const keyRef = useRef<CryptoKey | null>(null)
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  // Keep the controls in sync with the query the model/host used for the first render.
  const seeded = useRef(false)
  useEffect(() => {
    if (data && !seeded.current) {
      seeded.current = true
      setFilter(data.query.filter); setSort(data.query.sort_by); setSearch(data.query.search)
    }
  }, [data])

  const hideAll = useCallback(() => {
    for (const t of Object.values(timers.current)) clearTimeout(t)
    timers.current = {}
    setRevealed({})
  }, [])

  const lock = useCallback(() => {
    keyRef.current = null
    setUnlocked(false)
    hideAll()
  }, [hideAll])

  const bumpIdle = useCallback(() => {
    clearTimeout(idleTimer.current)
    if (keyRef.current) idleTimer.current = setTimeout(lock, IDLE_LOCK_MS)
  }, [lock])

  useEffect(() => {
    app.onteardown = async () => { lock(); return {} }
    window.addEventListener('pointerdown', bumpIdle)
    return () => {
      window.removeEventListener('pointerdown', bumpIdle)
      clearTimeout(idleTimer.current)
    }
  }, [app, lock, bumpIdle])

  const load = useCallback(async (next: { filter: Filter; sort: Sort; search: string }) => {
    setBusy(true)
    try {
      const res = await app.callServerTool({
        name: 'list_vouchers',
        arguments: { filter: next.filter, sort_by: next.sort, search: next.search || undefined, limit: 100 },
      })
      if (res.isError) {
        setError(res.content?.find(c => c.type === 'text')?.text ?? 'שגיאה בטעינה')
      } else {
        setData(res.structuredContent as unknown as ListData)
        setError(null)
      }
    } catch {
      setError('החיבור לשרת נכשל. נסה שוב.')
    } finally {
      setBusy(false)
    }
  }, [app, setBusy, setData, setError])

  // Debounced search
  const firstSearch = useRef(true)
  useEffect(() => {
    if (firstSearch.current) { firstSearch.current = false; return }
    const t = setTimeout(() => void load({ filter, sort, search }), 350)
    return () => clearTimeout(t)
  }, [search]) // eslint-disable-line react-hooks/exhaustive-deps

  const setFilterAndLoad = (f: Filter) => { setFilter(f); void load({ filter: f, sort, search }) }
  const toggleSort = () => { const s: Sort = sort === 'expiry' ? 'balance' : 'expiry'; setSort(s); void load({ filter, sort: s, search }) }

  const scheduleHide = (id: string) => {
    clearTimeout(timers.current[id])
    timers.current[id] = setTimeout(() => setRevealed(r => { const n = { ...r }; delete n[id]; return n }), SECRET_VISIBLE_MS)
  }

  const reveal = useCallback(async (card: Card) => {
    if (card.is_e2ee && !keyRef.current) { setPendingReveal(card.id); setSheet(true); return }
    setRevealed(r => ({ ...r, [card.id]: { status: 'loading' } }))
    try {
      const res = await app.callServerTool({ name: 'get_voucher_secret', arguments: { id: card.id } })
      if (res.isError) throw new Error('server')
      const s = res.structuredContent as unknown as { code: string | null; cvv: string | null; is_e2ee: boolean }
      let code = s.code, cvv = s.cvv
      if (s.is_e2ee) {
        const key = keyRef.current
        if (!key) { setPendingReveal(card.id); setSheet(true); setRevealed(r => { const n = { ...r }; delete n[card.id]; return n }); return }
        code = await decryptSecret(key, code)
        cvv = await decryptSecret(key, cvv)
      }
      setRevealed(r => ({ ...r, [card.id]: { status: 'shown', code, cvv } }))
      scheduleHide(card.id)
      bumpIdle()
    } catch {
      setRevealed(r => ({ ...r, [card.id]: { status: 'error', message: card.is_e2ee ? 'הפענוח נכשל. ייתכן שהכספת נעולה.' : 'לא ניתן להציג את הקוד כרגע.' } }))
    }
  }, [app, bumpIdle])

  const hide = (id: string) => setRevealed(r => { const n = { ...r }; delete n[id]; return n })

  const onUnlocked = (key: CryptoKey) => {
    keyRef.current = key
    setUnlocked(true)
    setSheet(false)
    bumpIdle()
    const id = pendingReveal
    setPendingReveal(null)
    const card = id ? data?.vouchers.find(v => v.id === id) : undefined
    if (card) void reveal(card)
  }

  const openSite = (path: string) => {
    const base = data?.app_url
    if (base) void app.openLink({ url: base.replace(/\/$/, '') + path })
  }

  const s = data?.summary
  return (
    <div className="wrap" style={style}>
      <div className="top">
        <div className="brand">GiftSmart · הארנק שלי</div>
        {unlocked && <button className="lockbtn" onClick={lock}>🔒 נעל כספת</button>}
      </div>

      {s && (
        <div className="stats">
          <div className="stat"><b>{formatMoney(s.active_balance)}</b><span>יתרה זמינה</span></div>
          <div className="stat"><b>{s.active_count}</b><span>שוברים פעילים</span></div>
          <div className={`stat ${s.expiring_soon_count ? 'warn' : ''}`}><b>{s.expiring_soon_count}</b><span>פגים תוך 14 יום</span></div>
        </div>
      )}

      <div className="controls">
        <div className="tabs" role="group" aria-label="סינון">
          {FILTERS.map(([f, label]) => (
            <button key={f} className="tab" aria-pressed={filter === f} onClick={() => setFilterAndLoad(f)}>{label}</button>
          ))}
        </div>
        <input className="search" type="search" placeholder="חיפוש חנות…" value={search} onChange={e => setSearch(e.target.value)} aria-label="חיפוש" />
        <button className="sort" onClick={toggleSort}>{sort === 'expiry' ? 'לפי תוקף' : 'לפי יתרה'} ⇅</button>
      </div>

      {error && <div className="error">{error}</div>}
      {!data && !error && <Skeleton />}
      {data && (
        <div className="list" aria-busy={busy} style={{ opacity: busy ? 0.6 : 1 }}>
          {data.vouchers.length === 0 && <div className="empty">אין שוברים להצגה</div>}
          {data.vouchers.map(v => (
            <VoucherCard key={v.id} v={v} state={revealed[v.id]} onReveal={() => void reveal(v)} onHide={() => hide(v.id)} />
          ))}
          {data.matched > data.vouchers.length && <div className="note">מוצגים {data.vouchers.length} מתוך {data.matched}</div>}
        </div>
      )}

      {sheet && (
        <UnlockSheet
          app={app}
          onClose={() => { setSheet(false); setPendingReveal(null) }}
          onUnlocked={onUnlocked}
          openSite={openSite}
        />
      )}
    </div>
  )
}

function VoucherCard({ v, state, onReveal, onHide }: { v: Card; state?: RevealState; onReveal: () => void; onHide: () => void }) {
  const pct = v.amount > 0 ? Math.max(0, Math.min(100, (v.balance / v.amount) * 100)) : 0
  const [copied, setCopied] = useState(false)
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch { /* selectable fallback */ }
  }
  return (
    <div className={`card ${v.is_archived ? 'dim' : ''}`}>
      <div className="row">
        <div className="avatar" aria-hidden>{initials(v.store_name)}</div>
        <div className="grow">
          <div className="name">{v.store_name}</div>
          {v.item_name && <div className="sub">{v.item_name}</div>}
        </div>
        <div className="bal"><b>{formatMoney(v.balance)}</b><span>מתוך {formatMoney(v.amount)}</span></div>
      </div>
      <div className="bar"><i style={{ width: `${pct}%` }} /></div>
      <div className="meta">
        {v.expiry_date || v.is_archived ? null : <span className="badge">ללא תוקף</span>}
        {!v.is_archived && v.expiry_status !== 'none' && (
          <span className={`badge ${v.expiry_status}`} title={formatDate(v.expiry_date)}>{expiryLabel(v.days_left, v.expiry_date)}</span>
        )}
        {v.is_archived && <span className="badge">בארכיון{v.archive_reason ? ` · ${v.archive_reason}` : ''}</span>}
        {v.is_locked && <span className="badge">🔐 נעול</span>}
        {v.is_shared && <span className="badge">משותף</span>}
        {v.is_e2ee && <span className="badge">🔒 מוצפן</span>}
        <span className="spacer" />
        {v.code_hint && !state && <span className="hint">{v.code_hint}</span>}
        {v.code_hint && !state && <button className="link" onClick={onReveal}>הצג קוד</button>}
        {state?.status === 'loading' && <span className="sub">טוען…</span>}
      </div>
      {state?.status === 'error' && <div className="msg" style={{ marginTop: 8 }}>{state.message}</div>}
      {state?.status === 'shown' && (
        <div className="secret">
          <div><div className="k">קוד</div><div className="v selectable">{state.code ?? '—'}</div></div>
          {state.cvv && <div><div className="k">CVV</div><div className="v selectable">{state.cvv}</div></div>}
          <div className="actions">
            {state.code && <button className="link" onClick={() => void copy(state.code!)}>{copied ? 'הועתק ✓' : 'העתק'}</button>}
            <button className="link" onClick={onHide}>הסתר</button>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Vault unlock sheet ───────────────────────────────────────────────────────

type Method = 'recovery' | 'password'

function UnlockSheet({ app, onClose, onUnlocked, openSite }: {
  app: McpApp
  onClose: () => void
  onUnlocked: (key: CryptoKey) => void
  openSite: (path: string) => void
}) {
  const [bundle, setBundle] = useState<VaultBundle | null | 'error'>(null)
  const [method, setMethod] = useState<Method>('recovery')
  const [value, setValue] = useState('')
  const [err, setErr] = useState<'format' | 'wrong' | 'generic' | null>(null)
  const [working, setWorking] = useState(false)

  useEffect(() => {
    let alive = true
    app.callServerTool({ name: 'get_vault_bundle', arguments: {} })
      .then(r => { if (alive) setBundle(r.isError ? 'error' : (r.structuredContent as unknown as VaultBundle)) })
      .catch(() => { if (alive) setBundle('error') })
    return () => { alive = false }
  }, [app])

  const doors = bundle && bundle !== 'error' && bundle.has_vault ? availableDoors(bundle) : null
  useEffect(() => { if (doors && !doors.recovery && doors.password) setMethod('password') }, [doors?.recovery, doors?.password]) // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async () => {
    if (!bundle || bundle === 'error' || !value) return
    setWorking(true); setErr(null)
    try {
      const res = method === 'recovery' ? await unlockWithRecovery(bundle, value) : await unlockWithPassword(bundle, value)
      if (res.ok) { setValue(''); onUnlocked(res.key); return }
      setErr(res.reason === 'format' ? 'format' : 'wrong')
    } catch {
      setErr('generic')
    } finally {
      setWorking(false)
      setValue('')   // never keep the phrase / password around after an attempt
    }
  }

  let body: React.ReactNode
  if (bundle === null) body = <p>טוען…</p>
  else if (bundle === 'error') body = <div className="msg">לא ניתן לטעון את נתוני הכספת. נסה שוב מאוחר יותר.</div>
  else if (!bundle.has_vault) body = <div className="msg info">לא נמצאה כספת מוצפנת בחשבון הזה.</div>
  else if (!doors || (!doors.recovery && !doors.password)) {
    body = (
      <>
        <div className="msg info">
          אין לחשבון שלך ביטוי שחזור או סיסמה שאפשר לפתוח איתם את הכספת מכאן
          {bundle.doors?.prf ? ' (נראה שהכספת נפתחת רק עם טביעת אצבע / passkey, שלא נתמכים בתוך Claude)' : ''}.
          {' '}באתר: הגדרות ← פרטיות ← ביטוי שחזור, אפשר ליצור ביטוי חדש.
        </div>
        <div className="btns"><button className="btn" onClick={() => openSite('/settings/privacy')}>פתח באתר</button><button className="btn secondary" onClick={onClose}>סגור</button></div>
      </>
    )
  } else {
    body = (
      <>
        <div className="methods" role="group" aria-label="שיטת פתיחה">
          <button className="tab" aria-pressed={method === 'recovery'} disabled={!doors.recovery} onClick={() => { setMethod('recovery'); setErr(null); setValue('') }}>ביטוי שחזור</button>
          <button className="tab" aria-pressed={method === 'password'} disabled={!doors.password} onClick={() => { setMethod('password'); setErr(null); setValue('') }}>סיסמה</button>
        </div>
        {!doors.recovery && doors.legacy && (
          <div className="msg info">הכספת נוצרה בגרסה ישנה ועדיין אין לה ביטוי שחזור. התחבר לאתר פעם אחת עם הסיסמה, והאתר ישדרג אותה אוטומטית.</div>
        )}
        {method === 'recovery'
          ? <p>הדבק או הקלד את ביטוי השחזור (24 תווים). אפשר עם רווחים או מקפים, באותיות גדולות או קטנות.</p>
          : <p>סיסמת ההתחברות שלך ל-GiftSmart. היא לא נשלחת לשום מקום: הפענוח מתבצע כאן בלבד.</p>}
        <form onSubmit={e => { e.preventDefault(); void submit() }}>
          <input
            className="field"
            type={method === 'password' ? 'password' : 'text'}
            value={value}
            onChange={e => setValue(e.target.value)}
            placeholder={method === 'recovery' ? 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX' : 'סיסמה'}
            autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} autoFocus
            aria-label={method === 'recovery' ? 'ביטוי שחזור' : 'סיסמה'}
          />
          {err === 'format' && <div className="msg">הביטוי צריך להכיל בדיוק 24 תווים (אותיות ומספרים). אפשר להדביק עם רווחים ומקפים.</div>}
          {err === 'wrong' && (
            <div className="msg">
              {method === 'recovery' ? 'ביטוי השחזור שגוי.' : 'הסיסמה שגויה.'}
              {method === 'password' && doors.legacy && ' אם הכספת נוצרה עם סיסמה נפרדת (גרסה ישנה), יש לשדרג אותה באתר: הגדרות ← פרטיות.'}
            </div>
          )}
          {err === 'generic' && <div className="msg">הפתיחה נכשלה. נסה שוב.</div>}
          <div className="btns">
            <button className="btn" type="submit" disabled={working || !value}>{working ? 'פותח…' : 'פתח כספת'}</button>
            <button className="btn secondary" type="button" onClick={onClose}>ביטול</button>
          </div>
        </form>
        <p style={{ marginTop: 10 }}>המפתח נשמר בזיכרון בלבד ונמחק כשסוגרים או אחרי 10 דקות ללא פעילות.</p>
      </>
    )
  }

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="פתיחת כספת">
      <div className="sheet">
        <h2>🔒 פתיחת הכספת המוצפנת</h2>
        {body}
      </div>
    </div>
  )
}
