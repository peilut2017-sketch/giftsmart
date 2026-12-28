import type { ComponentProps } from 'react'
import { GlassInput } from '../liquid-glass/glass-input'

type TextFieldProps = ComponentProps<typeof GlassInput>

/**
 * Standard single-line text field — a Liquid Glass input. Defaults tuned for dense forms:
 * no clear droplet (pass `clearable` for search-like fields), full width. Textareas, date,
 * file and range inputs stay native (they get the CSS glass-field look from index.css).
 */
export default function TextField({ clearable = false, className = 'w-full', size = 'md', ...rest }: TextFieldProps) {
  // The kit's field never shrinks, so `w-full` beside a ₪ sign or a button in a row pushed past
  // the edge and made the whole form slide sideways.
  const fit = /(^|\s)w-full(\s|$)/.test(className) ? `${className} shrink! min-w-0` : className
  return <GlassInput clearable={clearable} size={size} className={fit} {...rest} />
}
