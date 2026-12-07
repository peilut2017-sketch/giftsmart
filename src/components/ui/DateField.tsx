import { useEffect, useMemo, useRef, useState } from 'react'
import { GlassPopover, GlassPopoverContent, GlassPopoverTitle, GlassPopoverTrigger } from '../liquid-glass/glass-popover'
import Button from './Button'
import Icon from './Icon'
import TextField from './TextField'
import { useT } from '../../lib/i18n'
import { haptic } from '../../lib/haptics'

// ── ISO <-> display helpers (Israeli DD.MM.YYYY) ──────────────────────────────
const pad = (n: number) => String(n).padStart(2, '0')
const toISO = (y: number, m: number, d: number) => `${y}-${pad(m + 1)}-${pad(d)}`
function isoToDisplay(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  return m ? `${m[3]}.${m[2]}.${m[1]}` : ''
}
function parseISO(iso: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  return m ? { y: +m[1], m: +m[2] - 1, d: +m[3] } : null
}
/** A real calendar date only: 31.02 is rejected, not rolled into March. */
function build(d: number, m: number, y: number): string | null {
  if (m < 0 || m > 11 || d < 1 || d > 31) return null
  const dt = new Date(y, m, d)
  return dt.getFullYear() === y && dt.getMonth() === m && dt.getDate() === d ? toISO(y, m, d) : null
}
/** Fast typing: digits only, dots appear by themselves. 6 digits = DDMMYY (→ 20YY), 8 = DDMMYYYY. */
function formatTyped(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 8)
  if (digits.length > 4) return `${digits.slice(0, 2)}.${digits.slice(2, 4)}.${digits.slice(4)}`
  if (digits.length > 2) return `${digits.slice(0, 2)}.${digits.slice(2)}`
  return digits
}
function parseTyped(display: string): string | null {
  const digits = display.replace(/\D/g, '')
  if (digits.length === 8) return build(+digits.slice(0, 2), +digits.slice(2, 4) - 1, +digits.slice(4))
  if (digits.length === 6) return build(+digits.slice(0, 2), +digits.slice(2, 4) - 1, 2000 + +digits.slice(4))
  return null
}
const todayISO = () => { const n = new Date(); return toISO(n.getFullYear(), n.getMonth(), n.getDate()) }

interface DateFieldProps {
  /** `YYYY-MM-DD`, or '' for no date. */
  value: string
  onChange: (iso: string) => void
  ariaLabel: string
  /** Earliest / latest selectable day, `YYYY-MM-DD`. */
  min?: string
  max?: string
  placeholder?: string
  id?: string
  size?: 'sm' | 'md' | 'lg'
  className?: string
  /** Show the clear droplet while a date is set. */
  clearable?: boolean
  disabled?: boolean
  /** Called with the raw typed text, so a form can warn about a complete-but-impossible date (31.02) at save time. */
  onTextChange?: (text: string) => void
}

/**
 * Date field: type it fast (digits only, the dots appear by themselves) or open the glass
 * calendar from the button beside it — month arrows, tap the title to jump by month / year,
 * and "Today". Same `YYYY-MM-DD` contract as `<input type="date">`.
 */
export default function DateField({ value, onChange, ariaLabel, min, max, placeholder = 'DD.MM.YYYY', id, size = 'md', className = '', clearable = true, disabled, onTextChange }: DateFieldProps) {
  const { t, locale } = useT()
  const [text, setText] = useState(() => isoToDisplay(value))
  const [open, setOpen] = useState(false)
  const typing = useRef(false)

  // Follow outside changes (calendar pick, "+1 year" chips, a reset) but never clobber what is being typed.
  useEffect(() => {
    if (typing.current) { typing.current = false; return }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mirrors an external value into the typed text
    setText(isoToDisplay(value))
    onTextChange?.(isoToDisplay(value))
  }, [value]) // eslint-disable-line react-hooks/exhaustive-deps

  function handleText(raw: string) {
    const next = formatTyped(raw)
    setText(next)
    onTextChange?.(next)
    typing.current = true
    if (next === '') { onChange(''); return }
    const iso = parseTyped(next)
    if (iso && inRange(iso)) onChange(iso)
  }
  const inRange = (iso: string) => (!min || iso >= min) && (!max || iso <= max)
  const complete = text.replace(/\D/g, '').length >= 6
  const invalid = complete && (!parseTyped(text) || !inRange(parseTyped(text) as string))

  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <TextField
        size={size}
        className="min-w-0 flex-1"
        inputClassName="text-sm"
        id={id}
        type="text"
        inputMode="numeric"
        dir="ltr"
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        disabled={disabled}
        clearable={clearable}
        clearLabel={t('search.clear')}
        value={text}
        onValueChange={handleText}
        onFocus={e => e.currentTarget.select()}
        onBlur={() => { const iso = parseTyped(text); if (iso && inRange(iso)) { const d = isoToDisplay(iso); setText(d); onTextChange?.(d) } }}
      />
      <GlassPopover open={open} onOpenChange={o => setOpen(o)}>
        <GlassPopoverTrigger aria-label={t('date.pick')} disabled={disabled} className="w-12 px-0">
          <Icon name="calendar_today" size={20} />
        </GlassPopoverTrigger>
        <GlassPopoverContent over="edge" side="bottom" align="end" className="w-[19rem] max-w-[calc(100vw-1.5rem)]">
          <GlassPopoverTitle className="sr-only">{t('date.pick')}</GlassPopoverTitle>
          {open && (
            <div className="-m-4 rounded-[26px] bg-white/95 p-4 dark:bg-neutral-900/95">
            <Calendar
              value={value}
              min={min}
              max={max}
              locale={locale}
              onPick={iso => { haptic('light'); onChange(iso); setText(isoToDisplay(iso)); onTextChange?.(isoToDisplay(iso)); setOpen(false) }}
            />
            </div>
          )}
        </GlassPopoverContent>
      </GlassPopover>
    </div>
  )
}

function Calendar({ value, min, max, locale, onPick }: { value: string; min?: string; max?: string; locale: string; onPick: (iso: string) => void }) {
  const { t } = useT()
  const sel = parseISO(value)
  const now = new Date()
  const [view, setView] = useState({ y: sel?.y ?? now.getFullYear(), m: sel?.m ?? now.getMonth() })
  const [mode, setMode] = useState<'days' | 'months'>('days')
  const gridRef = useRef<HTMLDivElement>(null)
  const tag = locale === 'en' ? 'en-US' : 'he-IL'
  const today = todayISO()

  const monthName = (m: number, style: 'long' | 'short' = 'long') => new Intl.DateTimeFormat(tag, { month: style }).format(new Date(2024, m, 1))
  const weekdays = useMemo(() => {
    const f = new Intl.DateTimeFormat(tag, { weekday: 'narrow' })
    return Array.from({ length: 7 }, (_, i) => f.format(new Date(2024, 0, 7 + i))) // 2024-01-07 is a Sunday
  }, [tag])

  const first = new Date(view.y, view.m, 1).getDay() // 0 = Sunday
  const daysIn = new Date(view.y, view.m + 1, 0).getDate()
  const cells: (number | null)[] = [...Array.from({ length: first }, () => null), ...Array.from({ length: daysIn }, (_, i) => i + 1)]
  while (cells.length % 7) cells.push(null)

  const shift = (delta: number) => setView(v => { const d = new Date(v.y, v.m + delta, 1); return { y: d.getFullYear(), m: d.getMonth() } })
  const disabledDay = (iso: string) => (!!min && iso < min) || (!!max && iso > max)

  function onKey(e: React.KeyboardEvent, day: number) {
    const step = ({ ArrowLeft: 1, ArrowRight: -1, ArrowUp: -7, ArrowDown: 7 } as Record<string, number>)[e.key]
    if (step === undefined) return
    // Keys follow the visual direction: in RTL the grid runs right to left, so "left" is the next day.
    const dir = getComputedStyle(gridRef.current as Element).direction === 'rtl' ? 1 : -1
    const delta = e.key === 'ArrowLeft' || e.key === 'ArrowRight' ? step * dir * -1 : step
    e.preventDefault()
    const target = new Date(view.y, view.m, day + delta)
    setView({ y: target.getFullYear(), m: target.getMonth() })
    requestAnimationFrame(() => gridRef.current?.querySelector<HTMLButtonElement>(`[data-iso="${toISO(target.getFullYear(), target.getMonth(), target.getDate())}"]`)?.focus())
  }

  const arrow = 'grid size-9 place-items-center rounded-full text-text2 hover:bg-black/5 dark:hover:bg-white/10 active:scale-95 transition'
  return (
    <div className="p-3 select-none" data-glass-date>
      <div className="mb-2 flex items-center justify-between gap-1">
        <button type="button" aria-label={t('date.prev')} onClick={() => (mode === 'days' ? shift(-1) : setView(v => ({ ...v, y: v.y - 1 })))} className={arrow}>
          <Icon name="chevron_left" size={22} className="rtl:-scale-x-100" />
        </button>
        <button type="button" onClick={() => setMode(m => (m === 'days' ? 'months' : 'days'))} aria-live="polite" className="flex items-center gap-1 rounded-full px-3 py-1.5 text-[15px] font-bold text-text hover:bg-black/5 dark:hover:bg-white/10 transition">
          {mode === 'days' ? `${monthName(view.m)} ${view.y}` : view.y}
          <Icon name={mode === 'days' ? 'keyboard_arrow_down' : 'keyboard_arrow_up'} size={18} />
        </button>
        <button type="button" aria-label={t('date.next')} onClick={() => (mode === 'days' ? shift(1) : setView(v => ({ ...v, y: v.y + 1 })))} className={arrow}>
          <Icon name="chevron_left" size={22} className="ltr:-scale-x-100" />
        </button>
      </div>

      {mode === 'months' ? (
        <div className="grid grid-cols-3 gap-1.5 py-1">
          {Array.from({ length: 12 }, (_, m) => (
            <button
              key={m}
              type="button"
              onClick={() => { setView(v => ({ ...v, m })); setMode('days') }}
              className={`h-11 rounded-2xl text-sm font-semibold transition ${view.m === m ? 'bg-primary text-white dark:text-[#04210f]' : 'text-text hover:bg-black/5 dark:hover:bg-white/10'}`}
            >
              {monthName(m, 'short')}
            </button>
          ))}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-7 text-center text-[11px] font-semibold text-text3">
            {weekdays.map((w, i) => <span key={i} className="py-1">{w}</span>)}
          </div>
          <div ref={gridRef} role="grid" className="grid grid-cols-7 gap-y-0.5">
            {cells.map((day, i) => {
              if (day === null) return <span key={i} />
              const iso = toISO(view.y, view.m, day)
              const isSel = iso === value
              const isToday = iso === today
              const off = disabledDay(iso)
              return (
                <button
                  key={i}
                  type="button"
                  role="gridcell"
                  data-iso={iso}
                  aria-selected={isSel}
                  aria-current={isToday ? 'date' : undefined}
                  disabled={off}
                  tabIndex={isSel || (!value && isToday) || (!sel && day === 1 && !isToday) ? 0 : -1}
                  onKeyDown={e => onKey(e, day)}
                  onClick={() => onPick(iso)}
                  className={`mx-auto grid size-10 place-items-center rounded-full text-[15px] tabular-nums transition active:scale-90 disabled:opacity-30 disabled:pointer-events-none ${
                    isSel ? 'bg-primary font-bold text-white dark:text-[#04210f]' : isToday ? 'font-bold text-primary ring-1 ring-primary/60' : 'text-text hover:bg-black/5 dark:hover:bg-white/10'
                  }`}
                >
                  {day}
                </button>
              )
            })}
          </div>
        </>
      )}

      <div className="mt-2 flex items-center justify-between gap-2">
        <Button variant="primary" size="xs" disabled={disabledDay(today)} onClick={() => onPick(today)}>
          <Icon name="calendar_today" size={16} /> {t('date.today')}
        </Button>
        <span className="text-xs text-text3">{value ? isoToDisplay(value) : ''}</span>
      </div>
    </div>
  )
}
