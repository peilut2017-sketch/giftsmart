import type { ButtonHTMLAttributes, ComponentProps, ReactNode } from 'react'
import { GlassButton } from '../liquid-glass'

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger'
type Size = 'xs' | 'sm' | 'md' | 'lg'

interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  variant?: Variant
  size?: Size
  fullWidth?: boolean
  loading?: boolean
  /** Tinted-glass colour classes (`bg-* text-*`) for a button that is neither brand nor error, e.g. a gold or indigo action. */
  tone?: string
  children: ReactNode
}

// Old sizes were ~36 / 46 / 56px tall; the glass rows are 40 / 48 / 64px.
const GLASS_SIZE = { xs: 'sm', sm: 'md', md: 'lg', lg: 'xl' } as const

// Tinted glass takes its colour from a normal background class, so brand tokens flow
// straight through. Dark mode flips --c-primary to a light green, hence the dark label.
const TINT_CLASSES: Partial<Record<Variant, string>> = {
  primary: 'bg-primary text-white dark:text-[#04210f]',
  danger: 'bg-error text-white dark:text-[#2a0606]',
}

/**
 * Shared button primitive — a Liquid Glass button (WebGL2 refraction, plain frosted CSS
 * without it). `primary` / `danger` are tinted glass in the brand / error colour,
 * `secondary` is clear glass that bends the page behind it, `ghost` stays a quiet text button.
 */
export default function Button({
  variant = 'primary',
  size = 'md',
  fullWidth = false,
  loading = false,
  tone,
  disabled,
  className = '',
  children,
  onClick,
  ...rest
}: ButtonProps) {
  const width = fullWidth ? 'w-full' : ''

  if (variant === 'ghost') {
    return (
      <button
        disabled={disabled || loading}
        onClick={onClick}
        className={`inline-flex items-center justify-center gap-2 rounded-full font-semibold text-text2 transition-[transform,background-color] duration-[160ms] ease-out-strong hover:bg-primary-light/50 active:scale-[0.97] disabled:opacity-50 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-primary/25 ${size === 'xs' ? 'h-8 px-3 text-xs' : size === 'sm' ? 'h-10 px-4 text-sm' : size === 'lg' ? 'h-14 px-7 text-base' : 'h-12 px-5 text-[15px]'} ${width} ${className}`}
        {...rest}
      >
        {loading ? '…' : children}
      </button>
    )
  }

  const tinted = tone ?? TINT_CLASSES[variant]
  return (
    <GlassButton
      size={GLASS_SIZE[size]}
      material={tinted ? 'tinted' : 'clear'}
      disabled={disabled || loading}
      onClick={onClick as ComponentProps<typeof GlassButton>['onClick']}
      className={`${tinted ?? ''} font-bold ${width} ${className}`}
      {...rest}
    >
      {loading ? '…' : children}
    </GlassButton>
  )
}
