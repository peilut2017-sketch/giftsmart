import { useEffect, useState } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useT } from '../lib/i18n'
import Icon from './ui/Icon'
import { haptic } from '../lib/haptics'
import { GlassButton, GlassCard, GlassLens } from './liquid-glass'

/**
 * Liquid Glass bottom nav: a floating capsule of glass (the page scrolls and bends behind
 * it), a travelling lens that slides to the active tab, and a tinted glass "add" button
 * raised in the middle slot. 5 slots — Wallet / Search / Add / Stats / Profile; Market,
 * Discounts, Archive and Admin are reached from Settings ("Profile").
 *
 * The Add button is a DOM sibling of the tab row (not a tab), so it never competes with
 * the row's selection logic.
 */
const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], dialog[open]'

/**
 * True while a modal/sheet is up: `useBodyScrollLock` mirrors that on <html data-modal-open>,
 * but several overlays (add-voucher, welcome, upgrade…) are plain `role="dialog"` markup, so
 * the DOM is watched for those too.
 */
function useModalOpen() {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const el = document.documentElement
    let raf = 0
    const sync = () => {
      raf = 0
      setOpen(el.hasAttribute('data-modal-open') || !!document.querySelector(MODAL_SELECTOR))
    }
    const schedule = () => { if (!raf) raf = requestAnimationFrame(sync) }
    sync()
    const mo = new MutationObserver(schedule)
    mo.observe(document.body, { childList: true, subtree: true })
    mo.observe(el, { attributes: true, attributeFilter: ['data-modal-open'] })
    return () => { mo.disconnect(); if (raf) cancelAnimationFrame(raf) }
  }, [])
  return open
}

export default function BottomNav() {
  const modalOpen = useModalOpen()
  const navigate = useNavigate()
  const location = useLocation()
  const { t } = useT()

  const items = [
    { icon: 'account_balance_wallet', label: t('nav.wallet'),   path: '/' },
    { icon: 'confirmation_number',    label: t('nav.search'),   path: '/search' },
    { icon: 'bar_chart',              label: t('nav.stats'),    path: '/stats' },
    { icon: 'settings',               label: t('nav.settings'), path: '/settings' },
  ]

  const activeIdx = (() => {
    const p = location.pathname
    const i = items.findIndex(item => (item.path === '/' ? p === '/' : p.startsWith(item.path)))
    return i === -1 ? 0 : i
  })()

  // Scroll direction: the bar reads a touch more opaque while content scrolls under it.
  const [scrolledDown, setScrolledDown] = useState(false)
  useEffect(() => {
    let lastY = window.scrollY
    let ticking = false
    function onScroll() {
      if (ticking) return
      ticking = true
      requestAnimationFrame(() => {
        const y = window.scrollY
        if (Math.abs(y - lastY) > 4) {
          setScrolledDown(y > lastY && y > 40)
          lastY = y
        }
        ticking = false
      })
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  function renderTab(item: (typeof items)[number], idx: number) {
    const active = activeIdx === idx
    return (
      <button
        key={item.path}
        type="button"
        role="tab"
        aria-selected={active}
        aria-label={item.label}
        aria-current={active ? 'page' : undefined}
        onClick={() => { haptic('light'); navigate(item.path) }}
        className="relative flex h-14 min-w-14 flex-col items-center justify-center gap-0.5 rounded-full px-3.5 transition-transform active:scale-[0.96] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary/60"
      >
        {active && (
          <span
            data-glass-highlight
            className="absolute inset-0 rounded-full bg-white/70 dark:bg-white/14 [[data-glass-moving]_&]:opacity-0"
          />
        )}
        <span className="relative z-20 flex flex-col items-center gap-0.5">
          <Icon
            name={item.icon}
            size={24}
            filled={active}
            color={active ? 'var(--c-primary)' : 'var(--c-text2)'}
          />
          <span
            className="text-[11px] font-semibold whitespace-nowrap leading-none"
            style={{ color: active ? 'var(--c-primary)' : 'var(--c-text2)' }}
          >
            {item.label}
          </span>
        </span>
      </button>
    )
  }

  // The nav's glass is drawn on the engine's shared surface, so merely hiding the element let
  // the add button's glass bleed through the sheet above it (a bump on its footer button).
  // Unmount it while a modal is up; it rebuilds when the modal closes.
  if (modalOpen) return null

  return (
    <nav className="bottom-nav" aria-label={t('nav.primary.aria')} data-scrolled={scrolledDown}>
      <GlassCard live blur={8} tint={scrolledDown ? 0.78 : 0.62} className="relative h-full w-full rounded-full">
        <div
          role="tablist"
          aria-label={t('nav.primary.aria')}
          className="relative isolate flex h-full w-full items-center justify-around px-2"
        >
          <GlassLens value={items[activeIdx]?.path ?? '/'} />
          {/* Two halves with an inert spacer between them so the Add button gets its own
              reserved slot instead of crowding the search / stats tabs. */}
          {items.slice(0, 2).map((item, idx) => renderTab(item, idx))}
          <div aria-hidden="true" className="min-w-14 px-3" style={{ visibility: 'hidden' }} />
          {items.slice(2).map((item, i) => renderTab(item, i + 2))}
        </div>
      </GlassCard>

      {/* "Add" — opens the add-voucher overlay in place (GlobalAddVoucher listens for the event).
          Positioned by a wrapper so the glass button's own press transforms stay free. */}
      <div className="absolute left-1/2 -top-3 z-30 -translate-x-1/2">
        <GlassButton
          data-guide="fab"
          material="tinted"
          size="lg"
          aria-label={t('form.add.voucher')}
          onClick={() => { haptic('light'); window.dispatchEvent(new CustomEvent('gs-open-add-voucher')) }}
          className="w-14 bg-primary px-0! text-white dark:text-[#04210f]"
          icon={<Icon name="add" size={28} />}
        />
      </div>
    </nav>
  )
}
