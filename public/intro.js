// Runs before the first paint (a file, not an inline script, because of the CSP in vercel.json).
// Applies the saved theme and decides which opening animation plays:
//   full  – first time on this device, or coming back from a sign-in
//   quick – every other opening
//   done  – a reload within seconds of the last one: the finished logo, no drawing
//   still – reduced motion: the finished logo, nothing moves
// Web visitors who aren't signed in, and public gift/share links, get none.
(function () {
  var html = document.documentElement
  try {
    var theme = localStorage.getItem('gs_theme')
    if (theme !== 'dark' && theme !== 'light') theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    html.setAttribute('data-theme', theme)

    if (/^\/(s|gift)\//.test(location.pathname)) return
    // Same signals as isAppMode() in src/lib/appMode.ts
    var cap = window.Capacitor
    var app = (cap && ((cap.isNativePlatform && cap.isNativePlatform()) || cap.isNative)) ||
      matchMedia('(display-mode: standalone), (display-mode: fullscreen), (display-mode: minimal-ui)').matches ||
      navigator.standalone === true ||
      document.referrer.indexOf('android-app://') === 0 ||
      sessionStorage.getItem('gs_app_mode') === '1'
    var signedIn = Object.keys(localStorage).some(function (k) { return /^sb-.+-auth-token$/.test(k) })
    var signingIn = /[?&]code=/.test(location.search) || /access_token=/.test(location.hash)
    if (!app && !signedIn && !signingIn) return

    var a11y = JSON.parse(localStorage.getItem('a11y_prefs') || '{}')
    var last = +(sessionStorage.getItem('gs_intro_at') || 0)
    var kind = a11y.noMotion || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'still'
      : signingIn ? 'full'
      : Date.now() - last < 10000 ? 'done'
      : localStorage.getItem('gs_intro_seen') ? 'quick' : 'full'
    localStorage.setItem('gs_intro_seen', '1')
    sessionStorage.setItem('gs_intro_at', String(Date.now()))
    html.setAttribute('data-intro', kind)
  } catch (e) { /* storage blocked: open without the animation */ }
})()
