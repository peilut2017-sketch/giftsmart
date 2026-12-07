import type { ReactNode } from 'react'
import { useT } from '../lib/i18n'
import { haptic } from '../lib/haptics'
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
} from './liquid-glass/glass-dialog'

interface Props {
  title: string
  message?: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
  children?: ReactNode
}

/**
 * Confirmation as a Liquid Glass alert dialog. Call sites mount it conditionally, so it is
 * always open while mounted: any way out reports through onConfirm / onCancel and the
 * caller unmounts it. Cancel comes first and takes initial focus; the confirming answer is
 * the main (solid) action, or the red destructive one when `danger` is set.
 */
export default function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger = false,
  onConfirm,
  onCancel,
  children,
}: Props) {
  const { t } = useT()

  return (
    <GlassDialog
      alert
      open
      onOpenChange={(open, details) => {
        if (open) return
        if (details?.returnValue === 'confirm') {
          haptic(danger ? 'heavy' : 'light')
          onConfirm()
        } else {
          onCancel()
        }
      }}
    >
      <GlassDialogContent>
        <GlassDialogTitle>{title}</GlassDialogTitle>
        {message && <GlassDialogDescription>{message}</GlassDialogDescription>}
        {children && <div className="min-h-0 overflow-y-auto">{children}</div>}
        <GlassDialogFooter>
          <GlassDialogClose value="cancel">{cancelLabel ?? t('app.cancel')}</GlassDialogClose>
          <GlassDialogClose value="confirm" variant={danger ? 'destructive' : 'solid'}>
            {confirmLabel ?? t('app.confirm')}
          </GlassDialogClose>
        </GlassDialogFooter>
      </GlassDialogContent>
    </GlassDialog>
  )
}
