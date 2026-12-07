import { Switch as GlassSwitch } from '../liquid-glass/controls/Switch'
import { useTheme } from '../../contexts/ThemeContext'
import { haptic } from '../../lib/haptics'

/** Brand track colour per theme — the glass controls take a literal colour, not a CSS variable. */
export const BRAND_COLOR = { light: '#117f3a', dark: '#22c55e' } as const

interface SwitchProps {
  checked: boolean
  onChange: (v: boolean) => void
  size?: 'sm' | 'md'
  ariaLabel?: string
  disabled?: boolean
}

/**
 * Settings toggle — the Liquid Glass Switch (the knob swells into a lens while it crosses
 * the track). Same call surface as the plain switch it replaced, so every settings row
 * keeps working; the label stays with the row, not the control.
 */
export default function Switch({ checked, onChange, size = 'md', ariaLabel, disabled = false }: SwitchProps) {
  const { theme } = useTheme()
  return (
    <span className="inline-flex shrink-0 [&_label]:sr-only" dir="ltr">
      <GlassSwitch
        label={ariaLabel ?? ''}
        checked={checked}
        disabled={disabled}
        size={size}
        color={BRAND_COLOR[theme]}
        theme={theme}
        onChange={v => { haptic('light'); onChange(v) }}
      />
    </span>
  )
}
