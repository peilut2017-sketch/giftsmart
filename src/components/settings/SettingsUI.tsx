import type React from 'react'
import { useLocation } from 'react-router-dom'
import Icon from '../ui/Icon'
import { useT } from '../../lib/i18n'
import { useViewTransitionNavigate } from '../../hooks/useViewTransitionNavigate'

/** Shared header for every settings sub-page — back button + title, normal flow (not
    fixed/sticky; these are short simple pages so a header that scrolls away with the
    rest of the content is fine, and avoids the app's known position:sticky/fixed pitfalls
    that only matter for long, complex pages like Checkout). */
export function SettingsSubHeader({ title, action }: { title: string; action?: React.ReactNode }) {
  const { goBack } = useViewTransitionNavigate()
  const { pathname } = useLocation()
  const { t } = useT()
  return (
    <div data-vt-hero={`s:${pathname}`} className="bg-surface border-b border-border px-4 py-3 flex items-center gap-3">
      <button onClick={goBack} aria-label={t('app.back')} className="w-9 h-9 rounded-full flex items-center justify-center hover:bg-bg">
        <Icon name="arrow_forward" size={22} color="var(--c-text)" className="dir-flip" />
      </button>
      <h1 className="text-base font-bold text-text flex-1 min-w-0 truncate">{title}</h1>
      {action}
    </div>
  )
}

export function MenuItem({ icon, label, desc, onClick, danger = false, right }: { icon: string; label: string; desc?: string; onClick?: () => void; danger?: boolean; right?: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className="w-full flex items-center gap-3 p-4 transition-colors rounded-2xl text-start hover:bg-bg"
    >
      <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${danger ? 'bg-error/10' : 'bg-bg'}`}>
        <Icon name={icon} size={20} color={danger ? 'var(--c-error)' : 'var(--c-text2)'} />
      </div>
      <div className="flex-1 min-w-0">
        <p className={`text-sm font-medium ${danger ? 'text-error' : 'text-text'}`}>{label}</p>
        {desc && <p className="text-xs text-text3">{desc}</p>}
      </div>
      {right || <Icon name="chevron_left" size={16} color="var(--c-text3)" className="dir-flip" />}
    </button>
  )
}

export function SL({ children }: { children: React.ReactNode }) {
  return <div className="text-[11px] font-bold text-text3 uppercase tracking-wider px-5 pt-4 pb-1.5">{children}</div>
}

export function Card({ children }: { children: React.ReactNode }) {
  return <div className="bg-surface rounded-card shadow-card overflow-hidden mb-1">{children}</div>
}

export function Spinner({ color = 'var(--c-primary)', size = 20 }: { color?: string; size?: number }) {
  return <Icon name="progress_activity" size={size} color={color} className="animate-spin" />
}

/** Re-exported so every settings page keeps importing it from here. */
export { default as Switch } from '../ui/Switch'
