export type ExpiryStatus = 'expired' | 'critical' | 'warning' | 'ok' | 'none'

export function formatMoney(n: number): string {
  return `₪${(Number.isFinite(n) ? n : 0).toLocaleString('he-IL', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`
}

export function formatDate(iso: string | null): string {
  const m = iso && /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  return m ? `${m[3]}/${m[2]}/${m[1]}` : ''
}

/** Same wording as the website's getExpiryLabel. */
export function expiryLabel(days: number | null, iso: string | null): string {
  if (days === null) return 'ללא תוקף'
  if (days < 0) return 'פג תוקף'
  if (days === 0) return 'פג היום!'
  if (days === 1) return 'נותר יום אחד'
  if (days <= 14) return `נותרו ${days} ימים`
  return formatDate(iso)
}

export function initials(name: string): string {
  const w = name.trim().split(/\s+/).filter(Boolean)
  return (w.length > 1 ? w[0][0] + w[1][0] : (w[0] ?? '?').slice(0, 2)).toUpperCase()
}
