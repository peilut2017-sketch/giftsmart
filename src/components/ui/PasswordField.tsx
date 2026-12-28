import type { ComponentProps, ReactNode } from 'react'
import Icon from './Icon'
import TextField from './TextField'
import { useT } from '../../lib/i18n'

type PasswordFieldProps = Omit<ComponentProps<typeof TextField>, 'type' | 'end'> & {
  /** Whether the password is currently shown (the caller owns the state). */
  show: boolean
  onToggle: () => void
  /** Leading icon inside the glass (e.g. a lock). */
  start?: ReactNode
}

/** Glass password field with a show/hide eye inside the glass. */
export default function PasswordField({ show, onToggle, start, ...rest }: PasswordFieldProps) {
  const { t } = useT()
  return (
    <TextField
      {...rest}
      type={show ? 'text' : 'password'}
      start={start}
      end={
        <button
          type="button"
          onClick={onToggle}
          aria-label={show ? t('auth.hide.password') : t('auth.show.password')}
          className="grid size-7 place-items-center rounded-full text-text3"
        >
          <Icon name={show ? 'visibility_off' : 'visibility'} size={18} />
        </button>
      }
    />
  )
}
