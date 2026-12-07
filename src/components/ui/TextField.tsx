import type { ComponentProps } from 'react'
import { GlassInput } from '../liquid-glass/glass-input'

type TextFieldProps = ComponentProps<typeof GlassInput>

/**
 * Standard single-line text field — a Liquid Glass input. Defaults tuned for dense forms:
 * no clear droplet (pass `clearable` for search-like fields), full width. Textareas, date,
 * file and range inputs stay native (they get the CSS glass-field look from index.css).
 */
export default function TextField({ clearable = false, className = 'w-full', size = 'md', ...rest }: TextFieldProps) {
  return <GlassInput clearable={clearable} size={size} className={className} {...rest} />
}
