import type { ReactNode } from 'react'
import { GlassSelect, type GlassSelectOption } from '../liquid-glass/glass-select'

interface SelectProps {
  /** Accessible name. The kit shows `label` above the field; here it is kept for screen readers only. */
  ariaLabel: string
  options: GlassSelectOption[]
  value: string
  onChange: (value: string) => void
  placeholder?: string
  disabled?: boolean
  /** Width etc. The kit's own `w-64` is overridden with an important utility, e.g. `w-full!`. */
  className?: string
  /** Visible label instead of the sr-only one. */
  label?: ReactNode
}

/** Liquid Glass select: a 48px glass field whose list unfolds out of the field itself. */
export default function Select({ ariaLabel, options, value, onChange, placeholder, disabled, className = 'w-full!', label }: SelectProps) {
  return (
    <div className={label ? 'contents' : 'contents [&>div>*:first-child]:sr-only'}>
      <GlassSelect
        label={label ?? ariaLabel}
        options={options}
        value={value}
        onValueChange={v => { if (v !== null) onChange(v) }}
        placeholder={placeholder}
        disabled={disabled}
        className={className}
      />
    </div>
  )
}
