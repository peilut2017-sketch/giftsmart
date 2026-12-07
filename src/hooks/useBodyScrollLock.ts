import { useEffect } from 'react'

// Count of active locks, mirrored on <html data-modal-open>: while any modal/sheet is open the
// floating bottom nav is hidden (see index.css) so its glass can't bleed through the modal's own.
let locks = 0

/**
 * Locks body scroll while enabled=true (default).
 * Uses position:fixed approach which works on iOS Safari
 * (overflow:hidden on body alone does NOT prevent scroll on iOS).
 * Saves and restores scroll position on unlock.
 */
export function useBodyScrollLock(enabled: boolean = true) {
  useEffect(() => {
    if (!enabled) return

    locks++
    document.documentElement.setAttribute('data-modal-open', '')
    const scrollY = window.scrollY
    const body = document.body

    body.style.position = 'fixed'
    body.style.top = `-${scrollY}px`
    body.style.left = '0'
    body.style.right = '0'
    body.style.overflow = 'hidden'

    return () => {
      locks = Math.max(0, locks - 1)
      if (locks === 0) document.documentElement.removeAttribute('data-modal-open')
      body.style.position = ''
      body.style.top = ''
      body.style.left = ''
      body.style.right = ''
      body.style.overflow = ''
      window.scrollTo(0, scrollY)
    }
  }, [enabled])
}
