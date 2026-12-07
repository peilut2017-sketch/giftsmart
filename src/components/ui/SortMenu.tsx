import { GlassMenu, GlassMenuContent, GlassMenuRadioGroup, GlassMenuRadioItem, GlassMenuTrigger } from '../liquid-glass/glass-menu'
import Icon from './Icon'
import { haptic } from '../../lib/haptics'

interface SortMenuProps<K extends string> {
  value: K
  onChange: (key: K) => void
  /** Rows of the menu, in display order. */
  options: { key: K; label: string }[]
  /** Short label shown on the trigger; defaults to the selected option's label. */
  triggerLabel?: string
  ariaLabel: string
  className?: string
}

/** Sort picker: a glass button that grows into a radio menu (replaces the old chip rows). */
export default function SortMenu<K extends string>({ value, onChange, options, triggerLabel, ariaLabel, className = '' }: SortMenuProps<K>) {
  const current = options.find(o => o.key === value)?.label ?? ''
  return (
    <GlassMenu>
      <GlassMenuTrigger aria-label={ariaLabel} className={`gap-1.5 px-4 text-[13px] ${className}`}>
        <Icon name="tune" size={16} />
        <span>{triggerLabel ?? current}</span>
      </GlassMenuTrigger>
      <GlassMenuContent align="start" className="min-w-52">
        <GlassMenuRadioGroup value={value} onValueChange={(v: unknown) => { haptic('light'); onChange(v as K) }}>
          {options.map(o => (
            <GlassMenuRadioItem key={o.key} value={o.key}>{o.label}</GlassMenuRadioItem>
          ))}
        </GlassMenuRadioGroup>
      </GlassMenuContent>
    </GlassMenu>
  )
}
