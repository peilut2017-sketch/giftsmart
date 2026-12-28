import { BrowserRouter, Routes, Route, Navigate, useNavigate, useParams, useLocation } from 'react-router-dom'
import { AnimatePresence } from 'framer-motion'
import { Analytics } from '@vercel/analytics/react'
import { SpeedInsights } from '@vercel/speed-insights/react'
import AnimatedRoutes from './components/AnimatedRoutes'
import toast, { appToaster } from './lib/toast'
import { GlassToaster } from './components/liquid-glass/glass-toast'
import './lib/glassSetup'
import { AuthProvider, useAuth } from './contexts/AuthContext'
import { isAppMode, hasExplicitSignOut, markExplicitSignOut } from './lib/appMode'
import { VoucherProvider, useVouchers } from './contexts/VoucherContext'
import { SubscriptionProvider, useSubscription } from './contexts/SubscriptionContext'
import { MarketplaceProvider } from './contexts/MarketplaceContext'
import { DiscountsProvider } from './contexts/DiscountsContext'
import { E2EEProvider } from './contexts/E2EEContext'
import { ThemeProvider } from './contexts/ThemeContext'
import { LocaleProvider, useT } from './lib/i18n'
import { useExpiryNotifications } from './hooks/useNotifications'
import { refreshPushSubscription } from './lib/push'
import { supabase } from './lib/supabase'
import UpgradeSheet from './components/UpgradeSheet'
import AuthPage from './pages/AuthPage'
import LandingPage from './pages/LandingPage'
import HomePage from './pages/HomePage'
import BottomNav from './components/BottomNav'
import WelcomeModal from './components/WelcomeModal'
import GlobalAddVoucher from './components/GlobalAddVoucher'
import OfflineBanner from './components/OfflineBanner'
import LoginBanner from './components/LoginBanner'
import PWAInstallBanner from './components/PWAInstallBanner'
import BiometricGate from './components/BiometricGate'
import AccessibilityWidget from './components/AccessibilityWidget'
import RecoveryKeyModal from './components/RecoveryKeyModal'
import VaultMigrationModal from './components/VaultMigrationModal'
import VaultSetupSheet from './components/VaultSetupSheet'
import { isBiometricEnabled, getBiometricEmail, syncBiometricFromSupabase } from './lib/passkey'
import { readParkedGuestKey, readResealIds, clearMergeArtifacts } from './lib/e2eeMerge'
import { importVaultKey, decryptField, isEncryptedField } from './lib/e2ee'
import { fetchVaultBundle } from './lib/vaultBundle'
import { GiftSmartSplash } from './components/GiftSmartLogo'
import { hideIntro, showIntro, useIntroBoot, useIntroHold } from './lib/intro'
import OnboardingGuide from './components/OnboardingGuide'
import { AlertTriangle } from 'lucide-react'
import { Component, useState, useEffect, useLayoutEffect, useRef, lazy, Suspense } from 'react'
import { useE2EE } from './contexts/E2EEContext'
import type { ReactNode } from 'react'
import Button from './components/ui/Button'

const CheckoutPage     = lazy(() => import('./pages/CheckoutPage'))
const SearchPage       = lazy(() => import('./pages/SearchPage'))
const NotificationsPage = lazy(() => import('./pages/NotificationsPage'))
const ArchivePage      = lazy(() => import('./pages/ArchivePage'))
const StatsPage        = lazy(() => import('./pages/StatsPage'))
const SettingsPage     = lazy(() => import('./pages/SettingsPage'))
const AdminPage        = lazy(() => import('./pages/AdminPage'))
const AccessibilityPage = lazy(() => import('./pages/AccessibilityPage'))
const MarketplacePage  = lazy(() => import('./pages/MarketplacePage'))
const DiscountsPage    = lazy(() => import('./pages/DiscountsPage'))
const ListingDetailPage = lazy(() => import('./pages/ListingDetailPage'))
const BulkListPage     = lazy(() => import('./pages/BulkListPage'))
const PrivacyPage      = lazy(() => import('./pages/PrivacyPage'))
const TermsPage        = lazy(() => import('./pages/TermsPage'))
const SharedVoucherPage = lazy(() => import('./pages/SharedVoucherPage'))
const SettingsAccountPage       = lazy(() => import('./pages/settings/SettingsAccountPage'))
const SettingsWalletPage        = lazy(() => import('./pages/settings/SettingsWalletPage'))
const SettingsNotificationsPage = lazy(() => import('./pages/settings/SettingsNotificationsPage'))
const SettingsPrivacyPage       = lazy(() => import('./pages/settings/SettingsPrivacyPage'))
const SettingsAppearancePage    = lazy(() => import('./pages/settings/SettingsAppearancePage'))
const SettingsBackupPage        = lazy(() => import('./pages/settings/SettingsBackupPage'))
const SettingsAccessibilityPage = lazy(() => import('./pages/settings/SettingsAccessibilityPage'))
const SettingsAboutPage         = lazy(() => import('./pages/settings/SettingsAboutPage'))
const GiftPage         = lazy(() => import('./pages/GiftPage'))

function LoadingDots({ size = 'md' }: { size?: 'sm' | 'md' }) {
  const px = size === 'sm' ? 16 : 22
  return (
    <div
      className="gs-spinner"
      style={{ width: px, height: px, borderWidth: size === 'sm' ? 2 : 2.5 }}
      role="status"
      aria-label="טוען…"
    />
  )
}

// Legacy voucher-detail URL (kept alive by old Google-Calendar reminder links) —
// everything in-app navigates to /checkout/:id, which supersedes the old page.
function VoucherRedirect() {
  const { id } = useParams()
  return <Navigate to={`/checkout/${id}`} replace />
}

function PageSpinner() {
  useIntroHold(true)
  return (
    <div className="flex-1 flex items-center justify-center min-h-[200px]">
      <LoadingDots />
    </div>
  )
}


// `compact` renders a smaller, page-sized fallback (used around the routed
// page content) instead of the full-screen one (used once at the very top,
// as the last-resort safety net). Previously there was only ONE ErrorBoundary
// wrapping the entire app — a render crash on any single page (e.g. the
// support-message form) white-screened the whole app with no way back short
// of a full reload. Wrapping the routes separately means a page-level crash
// stays contained to that page, and — via the `key={pathname}` the caller
// passes — resets itself the moment the user navigates elsewhere.
class ErrorBoundary extends Component<{ children: ReactNode; compact?: boolean }, { hasError: boolean; message: string }> {
  constructor(props: { children: ReactNode; compact?: boolean }) {
    super(props)
    this.state = { hasError: false, message: '' }
  }
  static getDerivedStateFromError(err: unknown) {
    return { hasError: true, message: err instanceof Error ? err.message : String(err) }
  }
  componentDidCatch(err: unknown, info: unknown) {
    console.error('[ErrorBoundary]', err, info)
    hideIntro() // never leave the message under the logo
  }
  render() {
    if (this.state.hasError) {
      if (this.props.compact) {
        return (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center min-h-[300px]" dir="rtl">
            <AlertTriangle className="w-10 h-10 text-amber-500" />
            <h2 className="text-base font-bold">משהו השתבש בעמוד הזה</h2>
            <p className="text-xs text-gray-500">{this.state.message}</p>
            <Button size="sm" className="mt-1" onClick={() => { window.location.href = '/' }}>
              חזרה לדף הבית
            </Button>
          </div>
        )
      }
      return (
        <div className="min-h-screen flex flex-col items-center justify-center gap-4 p-6 text-center" dir="rtl">
          <AlertTriangle className="w-12 h-12 text-amber-500" />
          <h1 className="text-xl font-bold">משהו השתבש</h1>
          <p className="text-sm text-gray-500">{this.state.message}</p>
          <Button size="sm" className="mt-2" onClick={() => window.location.reload()}>
            רענן את הדף
          </Button>
        </div>
      )
    }
    return this.props.children
  }
}

const A11Y_WIDGET_KEY = 'a11y_widget_enabled'

const SEEN_PUSH_KEY = 'seen_push_broadcast_ids'

// Shows vault-related modals in priority order
function VaultModals() {
  const { pendingRecoveryPhrase, dismissRecoveryPhrase, needsMigration, needsOAuthVaultSetup } = useE2EE()
  const [migrationDismissed, setMigrationDismissed] = useState(false)
  const [oauthSetupDismissed, setOauthSetupDismissed] = useState(false)

  // Recovery key must be acknowledged before anything else
  if (pendingRecoveryPhrase) {
    return <RecoveryKeyModal phrase={pendingRecoveryPhrase} onDone={dismissRecoveryPhrase} />
  }

  // Migration prompt for users who had a separate vault passphrase.
  // onDone intentionally does nothing: a successful migration sets
  // pendingRecoveryPhrase and the branch above takes over. (It was previously
  // wired to dismissRecoveryPhrase, which silently threw away the freshly
  // minted recovery phrase before the user ever saw it.)
  // AnimatePresence stays mounted across the dismissal so the modal's exit
  // animation can play before it unmounts.
  const showMigration = needsMigration && !migrationDismissed

  return (
    <>
      <AnimatePresence>
        {showMigration && (
          <VaultMigrationModal
            onDone={() => {}}
            onSkip={() => setMigrationDismissed(true)}
          />
        )}
      </AnimatePresence>
      {/* OAuth users (Google etc.) who have no vault yet */}
      {!showMigration && needsOAuthVaultSetup && !oauthSetupDismissed && (
        <VaultSetupSheet open blocking onClose={() => setOauthSetupDismissed(true)} />
      )}
    </>
  )
}

// Builds the in-memory decrypted map whenever the vault opens or vouchers change
function E2EEBridge() {
  const { isVaultUnlocked, buildDecryptedMap, hasVault, encrypt } = useE2EE()
  const { vouchers, archivedVouchers, refreshVouchers } = useVouchers()
  const prevUnlocked = useRef(false)

  useEffect(() => {
    const justUnlocked = isVaultUnlocked && !prevUnlocked.current
    prevUnlocked.current = isVaultUnlocked
    if (!isVaultUnlocked) return
    const all = [...vouchers, ...archivedVouchers].filter(v => v.is_e2ee)
    if (all.length === 0 && !justUnlocked) return
    buildDecryptedMap(all)
  }, [isVaultUnlocked, vouchers, archivedVouchers]) // eslint-disable-line react-hooks/exhaustive-deps

  // Re-seal merged guest vouchers — zero server-side plaintext:
  // the rows arrived still sealed under the GUEST vault key, which was parked
  // on this device (e2eeMerge.ts). Here they are decrypted locally with the
  // parked key and immediately re-encrypted under THIS account's vault, after
  // which the parked key is wiped. Ids + key persist in localStorage, so a
  // restart or a late vault unlock (e.g. Google login) just resumes the work.
  const resealBusy = useRef(false)
  const resealRef = useRef<() => void>(() => {})
  useEffect(() => {
    resealRef.current = async () => {
      if (resealBusy.current) return
      const ids = readResealIds()
      if (!ids.length) return
      // Used to wait for `hasVault && isVaultUnlocked` unconditionally — an account
      // that merged guest data but has never turned E2EE on of its own accord has
      // no vault to wait for, so this stalled forever and the merged fields stayed
      // sealed under a key that lived only in localStorage. A vault the user HAS
      // but simply hasn't unlocked yet this session must still be waited for
      // (unsealing behind its back would silently drop their own encryption
      // choice) — only the "no vault at all" case gets the fallback.
      if (hasVault && !isVaultUnlocked) return // has a vault, just locked — keep waiting
      const targetHasOpenVault = hasVault && isVaultUnlocked
      if (!targetHasOpenVault) {
        // `hasVault` is seeded from a LOCAL cache and only corrected once E2EEContext's
        // own server check resolves — on a fresh device for an account that has a real
        // vault elsewhere, that leaves a window where it reads false before it's true.
        // Ask the server directly rather than trust that timing: a genuine vault here
        // means "wait", never "unseal".
        const serverBundle = await fetchVaultBundle()
        if (serverBundle) return // a vault exists server-side — wait for it to unlock
      }
      resealBusy.current = true
      try {
        const parked = readParkedGuestKey()
        const guestKey = parked ? await importVaultKey(parked) : null
        if (!guestKey) { clearMergeArtifacts(); return } // parked key lost — nothing more we can do
        const { data: rows, error } = await supabase
          .from('vouchers').select('id, code, cvv, is_e2ee').in('id', ids)
        if (error) return
        let allDone = true
        for (const r of rows ?? []) {
          if (!r.is_e2ee) continue
          try {
            const codePlain = isEncryptedField(r.code) ? await decryptField(guestKey, r.code) : r.code
            const cvvPlain = r.cvv && isEncryptedField(r.cvv) ? await decryptField(guestKey, r.cvv) : r.cvv
            const code = codePlain && targetHasOpenVault ? await encrypt(codePlain) : codePlain
            const cvv = cvvPlain && targetHasOpenVault ? await encrypt(cvvPlain) : cvvPlain
            const { error: upErr } = await supabase.from('vouchers')
              .update({ code, cvv, is_e2ee: targetHasOpenVault }).eq('id', r.id)
            if (upErr) allDone = false
          } catch { allDone = false }
        }
        if (allDone) {
          clearMergeArtifacts()
          refreshVouchers()
        }
      } finally {
        resealBusy.current = false
      }
    }
  })
  useEffect(() => {
    const onMerge = () => resealRef.current()
    window.addEventListener('gs-merge-completed', onMerge)
    // Also try on mount — resumes after a restart mid-flow
    resealRef.current()
    return () => window.removeEventListener('gs-merge-completed', onMerge)
  }, [])
  useEffect(() => {
    if (isVaultUnlocked) resealRef.current()
  }, [isVaultUnlocked])

  return null
}

function NotificationBridge() {
  const { vouchers } = useVouchers()
  const { user, profile, isAdmin } = useAuth()
  const { isPro } = useSubscription()
  useExpiryNotifications(vouchers, isPro, user?.id, user?.email ?? undefined, profile?.name ?? undefined)

  // Keep this device's Web Push subscription registered server-side (heals a
  // rotated endpoint and refreshes last_seen_at) — no-op unless the user already
  // granted notification permission and subscribed.
  useEffect(() => {
    if (!user) return
    refreshPushSubscription()
  }, [user?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Admin: receive push notification for new support messages from any page
  useEffect(() => {
    if (!isAdmin) return
    const channel = supabase
      .channel('admin-support-global')
      .on('postgres_changes', {
        event: 'INSERT', schema: 'public', table: 'support_messages',
      }, (payload) => {
        const msg = payload.new as { subject: string; user_email?: string; user_name?: string }
        if (Notification.permission === 'granted') {
          new Notification('📩 הודעת תמיכה חדשה', {
            body: `${msg.user_email || msg.user_name || 'משתמש'}: ${msg.subject}`,
            icon: '/notification-icon.png',
            tag: 'admin-support',
          })
        }
      })
      .on('postgres_changes', {
        event: 'INSERT', schema: 'public', table: 'support_message_replies',
      }, (payload) => {
        const reply = payload.new as { sender: string; message_id: string }
        if (reply.sender === 'user' && Notification.permission === 'granted') {
          new Notification('💬 תשובה חדשה מהמשתמש', {
            body: 'משתמש השיב להודעת תמיכה',
            icon: '/notification-icon.png',
            tag: 'admin-support-reply',
          })
        }
      })
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [isAdmin])

  // On mount: show any unseen push broadcasts + subscribe to future ones
  useEffect(() => {
    if (!user) return
    let seenIds: Set<string>
    try {
      seenIds = new Set(JSON.parse(localStorage.getItem(SEEN_PUSH_KEY) || '[]'))
    } catch {
      seenIds = new Set()
    }

    function showPush(id: string, title: string, body: string) {
      if (seenIds.has(id)) return
      seenIds.add(id)
      localStorage.setItem(SEEN_PUSH_KEY, JSON.stringify([...seenIds]))
      if (Notification.permission === 'granted') {
        new Notification(title, { body, icon: '/notification-icon.png' })
      }
    }

    // Fetch recent unseen broadcasts
    supabase
      .from('push_broadcasts')
      .select('*')
      .gte('created_at', new Date(Date.now() - 30 * 86400000).toISOString())
      .order('created_at', { ascending: true })
      .then(({ data }) => {
        data?.forEach(b => showPush(b.id, b.title, b.body))
      })

    // Realtime for future broadcasts
    const channel = supabase
      .channel('push-broadcasts')
      .on('postgres_changes', {
        event: 'INSERT', schema: 'public', table: 'push_broadcasts',
      }, (payload) => {
        const b = payload.new as { id: string; title: string; body: string }
        showPush(b.id, b.title, b.body)
      })
      .subscribe()

    return () => { supabase.removeChannel(channel) }
  }, [user])

  // Notify owner when someone updates balance via a shared link
  useEffect(() => {
    if (!user) return
    const channel = supabase
      .channel(`shared-balance-${user.id}`)
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'shared_balance_updates',
        filter: `owner_user_id=eq.${user.id}`,
      }, (payload) => {
        const { store_name, old_balance, new_balance, store_used } = payload.new as {
          store_name: string
          old_balance: number
          new_balance: number
          store_used?: string | null
        }
        const locationSuffix = store_used ? ` · ${store_used}` : ''
        toast(`יתרת "${store_name}" עודכנה: ₪${old_balance} ← ₪${new_balance}${locationSuffix}`, { duration: 6000 })
        if (Notification.permission === 'granted') {
          new Notification('יתרת שובר עודכנה', {
            body: `${store_name}: ₪${old_balance} → ₪${new_balance}${locationSuffix}`,
            icon: '/web-app-manifest-192x192.png',
          })
        }
      })
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [user])

  return <UpgradeSheet />
}

// App-mode first launch: creates the silent guest (anonymous) session. The user
// sees only the normal splash — never a "creating account" step. A network
// failure lands on a clear retry screen instead of a login wall or a loop.
function GuestBootstrap() {
  const { ensureAnonymousSession } = useAuth()
  const { t } = useT()
  const [failed, setFailed] = useState(false)
  const startedRef = useRef(false)
  const ensureRef = useRef(ensureAnonymousSession)
  useEffect(() => { ensureRef.current = ensureAnonymousSession })

  function attempt() {
    ensureRef.current().then(({ error }) => { if (error) setFailed(true) })
  }

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true
    attempt()
  })

  if (failed) {
    return (
      <div className="flex-1 min-h-dvh flex flex-col items-center justify-center gap-3 bg-bg p-8 text-center" dir="rtl">
        <p className="text-lg font-bold text-text">{t('guest.offline.title')}</p>
        <p className="text-sm text-text3 max-w-xs">{t('guest.offline.message')}</p>
        <Button className="mt-3" onClick={() => { setFailed(false); attempt() }}>
          {t('app.retry')}
        </Button>
        {/* Escape hatch: guest (anonymous) sign-in can fail for reasons a retry
            won't fix (anonymous auth disabled, project paused, auth rate-limit).
            Normal login/registration is a separate path that still works, so offer
            it instead of trapping the user on a retry-only dead end. */}
        <Button variant="secondary" className="mt-1" onClick={() => { markExplicitSignOut(); window.location.reload() }}>
          {t('guest.offline.signin')}
        </Button>
      </div>
    )
  }

  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-8 bg-bg">
      <GiftSmartSplash />
    </div>
  )
}

function AppRoutes() {
  const { user, loading, passwordRecovery, signOut } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [biometricLocked, setBiometricLocked] = useState(false)
  const [biometricSyncChecking, setBiometricSyncChecking] = useState(false)

  interface BannerData {
    id: string
    image_url: string
    display_duration: number
    skip_allowed: boolean
  }
  const [banners, setBanners] = useState<BannerData[]>([])
  const [bannerIndex, setBannerIndex] = useState(0)

  // Signing in inside the running app plays the full opening. Layout effect: it has to cover the
  // wallet before the first frame of it is painted.
  const wasSignedOutRef = useRef(false)
  useLayoutEffect(() => {
    if (loading) return
    if (!user) { wasSignedOutRef.current = true; return }
    if (wasSignedOutRef.current && !user.is_anonymous && !passwordRecovery && !sessionStorage.getItem('gift_return')) showIntro('full')
    wasSignedOutRef.current = false
  }, [user, loading, passwordRecovery])

  // After login: redirect back to gift page if user came from one
  useEffect(() => {
    if (!user) return
    const returnTo = sessionStorage.getItem('gift_return')
    if (returnTo) {
      sessionStorage.removeItem('gift_return')
      // Reject open-redirect attempts: only allow simple internal paths
      if (returnTo.startsWith('/') && !returnTo.startsWith('//')) {
        navigate(returnTo, { replace: true })
      }
    }
  }, [user, navigate])

  // After login: fetch all active banners to show in sequence
  useEffect(() => {
    if (!user) { setBanners([]); setBannerIndex(0); return }
    supabase.rpc('get_active_banners').then(({ data }) => {
      if (data && data.length > 0) setBanners(data)
    })
  }, [user?.id])
  const [widgetEnabled, setWidgetEnabled] = useState(
    () => localStorage.getItem(A11Y_WIDGET_KEY) !== 'false'
  )

  // Listen for settings changes from SettingsPage
  useEffect(() => {
    const onStorage = () => {
      setWidgetEnabled(localStorage.getItem(A11Y_WIDGET_KEY) !== 'false')
    }
    window.addEventListener('storage', onStorage)
    // Also poll for same-tab changes via custom event
    window.addEventListener('a11y-widget-toggle', onStorage)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('a11y-widget-toggle', onStorage)
    }
  }, [])

  useEffect(() => {
    if (!user) return

    function applyBiometricLock() {
      const biometricEmail = getBiometricEmail()
      if (biometricEmail && biometricEmail.toLowerCase() !== (user!.email ?? '').toLowerCase()) return
      const lastTs = parseInt(sessionStorage.getItem('gs_biometric_unlock_ts') || '0')
      if (Date.now() - lastTs > 5 * 60 * 1000) setBiometricLocked(true)
    }

    if (isBiometricEnabled()) {
      // Already in localStorage — lock synchronously, no Supabase round-trip needed
      applyBiometricLock()
    } else {
      // Not in localStorage — check Supabase (synced passkey from another device)
      setBiometricSyncChecking(true)
      ;(async () => {
        try {
          // Cap the wait: this holds the splash screen, and a slow network must not
          // keep the logo up for seconds just to learn about a synced passkey.
          const restored = await Promise.race([
            syncBiometricFromSupabase(),
            new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1500)),
          ])
          if (restored) applyBiometricLock()
        } finally {
          setBiometricSyncChecking(false)
        }
      })()
    }
  }, [user?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  if (loading || biometricSyncChecking) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-8 bg-bg">
        <GiftSmartSplash />
      </div>
    )
  }

  if (passwordRecovery) return <AuthPage initialMode="newPassword" />
  if (!user) {
    const path = window.location.pathname
    if (path === '/privacy') return <PrivacyPage />
    if (path === '/terms') return <TermsPage />
    // The accessibility statement is legally public — the landing footer links
    // to it, and without this branch a signed-out click just re-rendered the
    // landing page.
    if (path === '/accessibility') {
      return (
        <Suspense fallback={<PageSpinner />}>
          <AccessibilityPage />
        </Suspense>
      )
    }
    // /login?mode=register lands on the register tab — used by gift links and
    // marketing CTAs whose audience doesn't have an account yet.
    if (path === '/login') {
      const mode = new URLSearchParams(window.location.search).get('mode')
      return <AuthPage initialMode={mode === 'register' ? 'register' : undefined} />
    }
    // Installed app (TWA / installed PWA): no login wall. A guest (anonymous)
    // Supabase session is created silently and the wallet opens directly —
    // unless the user explicitly signed out, in which case they asked for the
    // login screen and must not be trapped back into a guest session.
    if (isAppMode()) {
      if (hasExplicitSignOut()) return <AuthPage />
      return <GuestBootstrap />
    }
    return <LandingPage />
  }

  if (biometricLocked) {
    return (
      <BiometricGate
        onUnlock={() => {
          sessionStorage.setItem('gs_biometric_unlock_ts', String(Date.now()))
          setBiometricLocked(false)
        }}
        onSignOut={() => { signOut(); setBiometricLocked(false) }}
      />
    )
  }

  if (banners.length > 0 && bannerIndex < banners.length) {
    const b = banners[bannerIndex]
    return (
      <LoginBanner
        imageUrl={b.image_url}
        duration={b.display_duration ?? 5}
        skipAllowed={b.skip_allowed ?? true}
        onDismiss={() => setBannerIndex(i => i + 1)}
      />
    )
  }

  return (
    <E2EEProvider>
    <SubscriptionProvider>
    <VoucherProvider>
    <DiscountsProvider>
    <MarketplaceProvider>
      <NotificationBridge />
      <E2EEBridge />
      <GlobalAddVoucher />
      <VaultModals />
      <WelcomeModal userId={user!.id} />
      {/* Skip to main content — visible on keyboard focus */}
      <a href="#main-content" className="skip-link">דלג לתוכן הראשי</a>
      {/* padding-bottom reserves space so content is never hidden behind the fixed BottomNav */}
      <div className="flex flex-col min-h-dvh w-full max-w-2xl mx-auto" style={{ paddingBottom: 'var(--nav-h)' }}>
        <OfflineBanner />
        <main id="main-content" className="flex-1 flex flex-col">
          <Suspense fallback={<PageSpinner />}>
            <ErrorBoundary compact key={location.pathname}>
            <AnimatedRoutes>
              <Route path="/" element={<HomePage />} />
              {/* In-app account screen: lets a GUEST register (upgrade in place)
                  or log into an existing account (with data merge). Registered
                  users have nothing to do here — send them to account settings. */}
              <Route path="/login" element={user && !user.is_anonymous ? <Navigate to="/settings/account" replace /> : <AuthPage />} />
              <Route path="/search" element={<SearchPage />} />
              <Route path="/notifications" element={<NotificationsPage />} />
              <Route path="/voucher/:id" element={<VoucherRedirect />} />
              <Route path="/checkout/:id" element={<CheckoutPage />} />
              <Route path="/archive" element={<ArchivePage />} />
              <Route path="/stats" element={<StatsPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="/settings/account" element={<SettingsAccountPage />} />
              <Route path="/settings/wallet" element={<SettingsWalletPage />} />
              <Route path="/settings/notifications" element={<SettingsNotificationsPage />} />
              <Route path="/settings/privacy" element={<SettingsPrivacyPage />} />
              <Route path="/settings/appearance" element={<SettingsAppearancePage />} />
              <Route path="/settings/backup" element={<SettingsBackupPage />} />
              <Route path="/settings/accessibility" element={<SettingsAccessibilityPage />} />
              <Route path="/settings/about" element={<SettingsAboutPage />} />
              <Route path="/admin" element={<AdminPage />} />
              <Route path="/accessibility" element={<AccessibilityPage />} />
              <Route path="/market" element={<MarketplacePage />} />
              <Route path="/discounts" element={<DiscountsPage />} />
              <Route path="/market/listing/:id" element={<ListingDetailPage />} />
              <Route path="/market/bulk" element={<BulkListPage />} />
              <Route path="/privacy" element={<PrivacyPage />} />
              <Route path="/terms" element={<TermsPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </AnimatedRoutes>
            </ErrorBoundary>
          </Suspense>
        </main>
        <PWAInstallBanner />
      </div>
      {/* BottomNav is outside the container so overflow:hidden/transform never traps it */}
      <BottomNav />
      {widgetEnabled && <AccessibilityWidget />}
      <OnboardingGuide />
    </MarketplaceProvider>
    </DiscountsProvider>
    </VoucherProvider>
    </SubscriptionProvider>
    </E2EEProvider>
  )
}


function ToasterWithLocale() {
  const { t } = useT()
  // Liquid Glass toasts: one region for the whole app, fed by src/lib/toast.ts.
  return (
    <GlassToaster
      toaster={appToaster}
      side="top"
      align="center"
      maxVisible={3}
      aria-label={t('toast.region')}
      title={t('toast.region')}
      labels={{ less: t('toast.less'), clear: t('toast.clear') }}
    />
  )
}

export default function App() {
  useIntroBoot()
  return (
    <ErrorBoundary>
    <ThemeProvider>
    <LocaleProvider>
    <BrowserRouter>
      <AuthProvider>
        <Suspense fallback={<PageSpinner />}>
          <Routes>
            <Route path="/s/:token" element={<SharedVoucherPage />} />
            <Route path="/gift/:token" element={<GiftPage />} />
            <Route path="/*" element={<AppRoutes />} />
          </Routes>
        </Suspense>
        <ToasterWithLocale />
      </AuthProvider>
      <Analytics />
      <SpeedInsights />
    </BrowserRouter>
    </LocaleProvider>
    </ThemeProvider>
    </ErrorBoundary>
  )
}
