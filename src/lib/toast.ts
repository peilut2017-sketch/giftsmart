import type { ReactNode } from 'react'
import { createToaster } from '../components/liquid-glass/glass-toast'

/**
 * App-wide toast queue, drawn by <GlassToaster toaster={appToaster} /> (mounted once in
 * App.tsx). The call surface deliberately mirrors the subset of `react-hot-toast` the app
 * used before the Liquid Glass redesign — `toast(msg, { icon, duration })`, `toast.success`,
 * `toast.error`, `toast.dismiss`, `toast.promise`, and render-function toasts — so call
 * sites only changed their import path.
 */
export const appToaster = createToaster<ReactNode>({ duration: 3500 })

interface LegacyOptions {
  id?: string
  /** react-hot-toast's `icon` was a leading emoji; here it is folded into the title. */
  icon?: ReactNode
  duration?: number
  description?: ReactNode
  /** Undo-style button. Passing `onAction` keeps the toast alive until it settles. */
  action?: { label: ReactNode; onAction?: () => unknown }
}

/** What a render-function toast receives (the part of react-hot-toast's `Toast` we use). */
export interface ToastHandle { id: string }
type Message = ReactNode | ((t: ToastHandle) => ReactNode)

let seq = 0
const nextId = () => `gs-toast-${Date.now().toString(36)}-${(seq++).toString(36)}`

function withIcon(title: ReactNode, icon?: ReactNode): ReactNode {
  if (icon === undefined || icon === null || icon === '') return title
  return typeof title === 'string' && typeof icon === 'string' ? `${icon} ${title}` : title
}

type Kind = 'default' | 'success' | 'error' | 'loading'

function show(kind: Kind, message: Message, opts: LegacyOptions = {}): string {
  const id = opts.id ?? nextId()
  const title = typeof message === 'function' ? message({ id }) : message
  const options = {
    id,
    title: withIcon(title, opts.icon),
    description: opts.description,
    duration: opts.duration,
    action: opts.action
      ? { label: opts.action.label, onAction: opts.action.onAction ? () => opts.action!.onAction!() : undefined }
      : undefined,
  }
  switch (kind) {
    case 'success': return appToaster.success(options)
    case 'error': return appToaster.error(options)
    case 'loading': return appToaster.loading(options)
    default: return appToaster(options)
  }
}

interface ToastFn {
  (message: Message, opts?: LegacyOptions): string
  success: (message: Message, opts?: LegacyOptions) => string
  error: (message: Message, opts?: LegacyOptions) => string
  loading: (message: Message, opts?: LegacyOptions) => string
  dismiss: (id?: string) => void
  promise: <T>(
    promise: Promise<T>,
    msgs: { loading: ReactNode; success?: ReactNode | ((v: T) => ReactNode); error?: ReactNode | ((e: unknown) => ReactNode) },
    opts?: LegacyOptions,
  ) => string
}

const toast: ToastFn = Object.assign(
  (message: Message, opts?: LegacyOptions) => show('default', message, opts),
  {
    success: (message: Message, opts?: LegacyOptions) => show('success', message, opts),
    error: (message: Message, opts?: LegacyOptions) => show('error', message, opts),
    loading: (message: Message, opts?: LegacyOptions) => show('loading', message, opts),
    dismiss: (id?: string) => appToaster.dismiss(id),
    promise: <T,>(
      promise: Promise<T>,
      msgs: { loading: ReactNode; success?: ReactNode | ((v: T) => ReactNode); error?: ReactNode | ((e: unknown) => ReactNode) },
      opts?: LegacyOptions,
    ) => appToaster.promise(promise, msgs, { duration: opts?.duration }),
  },
)

export default toast
export { toast }
