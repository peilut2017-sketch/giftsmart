import { useEffect } from 'react'

/**
 * The opening animation (markup: src/intro/intro.html, start: public/intro.js).
 *
 * It lives outside React, so it is already playing while the app's code loads. This module decides
 * when it leaves: once the logo has finished drawing AND nothing holds it. While something does,
 * the finished logo stays with light running along its lines.
 */
const html = document.documentElement
const LEAVE_MS = 480

let holds = 0
let booted = false
let run = 0
let checkTimer: number | undefined
let leaveTimer: number | undefined

const visible = () => html.hasAttribute('data-intro')
const leaving = () => html.hasAttribute('data-intro-out')

function logoDrawn(): Promise<unknown> {
  const el = document.getElementById('gs-intro')
  const drawing = (el?.getAnimations?.({ subtree: true }) ?? [])
    .filter(a => a.effect?.getComputedTiming().iterations !== Infinity)
  return Promise.allSettled(drawing.map(a => a.finished))
}

// A short pause, so the gap between one loading state ending and the next starting isn't "ready"
function check() {
  clearTimeout(checkTimer)
  checkTimer = window.setTimeout(async () => {
    if (!booted || holds > 0 || !visible() || leaving()) return
    const mine = run
    await logoDrawn()
    if (mine === run && holds === 0) hideIntro()
  }, 60)
}

export function hideIntro() {
  if (!visible() || leaving()) return
  html.setAttribute('data-intro-out', '')
  leaveTimer = window.setTimeout(() => {
    html.removeAttribute('data-intro')
    html.removeAttribute('data-intro-out')
  }, LEAVE_MS)
}

/** Plays it again inside the running app (after a sign-in, or a load that takes long). */
export function showIntro(kind: 'full' | 'quick') {
  if (visible() && !leaving()) return
  clearTimeout(leaveTimer)
  run++
  html.removeAttribute('data-intro-out')
  html.removeAttribute('data-intro')
  void html.offsetWidth // restart the CSS animations if it was on its way out
  const still = document.body.classList.contains('a11y-no-motion') || matchMedia('(prefers-reduced-motion: reduce)').matches
  html.setAttribute('data-intro', still ? 'still' : kind)
  check()
}

/** The app has rendered: from here on only holds keep the animation up. */
export function useIntroBoot() {
  useEffect(() => { booted = true; check() }, [])
}

/** Keeps the logo up while `active`, for at most `maxMs`. */
export function useIntroHold(active: boolean, maxMs?: number) {
  useEffect(() => {
    if (!active) return
    let held = true
    holds++
    const release = () => {
      if (!held) return
      held = false
      holds--
      check()
    }
    const timer = maxMs ? window.setTimeout(release, maxMs) : undefined
    return () => { clearTimeout(timer); release() }
  }, [active, maxMs])
}
