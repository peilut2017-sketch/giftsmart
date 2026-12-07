import type { ReactNode } from 'react'
import { Checkbox as GlassCheckbox } from '../liquid-glass/controls/Checkbox'
import { useTheme } from '../../contexts/ThemeContext'
import { haptic } from '../../lib/haptics'
import { BRAND_COLOR } from './Switch'

interface CheckboxProps {
  checked: boolean
  onChange: (checked: boolean) => void
  /** Label content. Rendered next to the box as a real <label>, so it may hold icons. */
  children?: ReactNode
  ariaLabel?: string
  size?: 'sm' | 'md' | 'lg'
  disabled?: boolean
  className?: string
  /** Override the brand colour (a literal hex/rgb — the glass can't read CSS variables). */
  color?: string
}

/** Liquid Glass checkbox: a box under a cap of clear glass, brand-coloured when checked. */
export default function Checkbox({ checked, onChange, children, ariaLabel, size = 'md', disabled = false, className = '', color }: CheckboxProps) {
  const { theme } = useTheme()
  return (
    <span className={`inline-flex items-start gap-2.5 ${className}`}>
      <span className="inline-flex shrink-0 pt-px [&_label]:sr-only" dir="ltr">
        <GlassCheckbox
          label={ariaLabel ?? ''}
          checked={checked}
          disabled={disabled}
          size={size}
          color={color ?? BRAND_COLOR[theme]}
          theme={theme}
          onChange={v => { haptic('light'); onChange(v) }}
        />
      </span>
      {children !== undefined && children !== null && (
        <span
          className={`text-sm text-text2 leading-snug ${disabled ? 'opacity-50' : 'cursor-pointer'}`}
          onClick={() => { if (!disabled) { haptic('light'); onChange(!checked) } }}
        >
          {children}
        </span>
      )}
    </span>
  )
}
