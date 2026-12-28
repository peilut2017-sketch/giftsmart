# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Vision

GiftSmart is a Hebrew-first (RTL) gift-card / voucher wallet PWA. Users store vouchers, track balances, share them with family members, send them as gifts, and buy/sell them on a built-in marketplace. The app runs entirely in the browser; Supabase provides auth, database, realtime, and edge functions.

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React 19, TypeScript, Vite 8 |
| Styling | Tailwind CSS 4 (CSS-first `@theme` in `src/index.css`), Liquid Glass UI kit (WebGL2), Framer Motion (route animations) |
| Routing | React Router v7 |
| Backend | Supabase (Postgres + Auth + Realtime + Edge Functions) |
| Deployment | Vercel (SPA: all paths rewrite to `/index.html`) |
| Extras | `@ui-sdk/core` + `@ui-sdk/react` (pinned beta, behaviour layer of the glass kit), Tesseract.js (OCR), jsbarcode / qrcode (code display), Recharts (stats), jsPDF (export) |

Required env vars (`VITE_` prefix = exposed to browser):

```
VITE_SUPABASE_URL
VITE_SUPABASE_ANON_KEY
VITE_ADMIN_EMAIL   # used to gate /admin route
VITE_APP_URL
```

Gemini API key and email credentials live in **Supabase Secrets** (never in the frontend).

## Commands

```bash
npm run dev       # dev server with HMR
npm run build     # tsc -b && vite build  (always run before pushing)
npm run lint      # eslint
npm run test      # vitest run (unit tests for the pure logic)
npm run preview   # preview the production build locally
```

Tests cover the pure logic where a mistake is expensive and invisible: money
formatting, expiry bands, the shared search matcher, CSV formula-injection
escaping, SMS amount parsing and the E2EE field guard (`src/**/__tests__`).
Everything with a UI or a Supabase dependency is still verified by running
`npm run build` and exercising the app.

## Architecture & Patterns

### Context provider tree (App.tsx)

Public routes (`/s/:token`, `/gift/:token`) sit outside all context providers — they are accessible without login.

Authenticated routes are wrapped in this exact nesting order:

```
ErrorBoundary
  ThemeProvider
    LocaleProvider           ← i18n (useT hook)
      BrowserRouter
        AuthProvider         ← user, profile, isAdmin
          AppRoutes (auth gate)
            E2EEProvider     ← vault encryption
              SubscriptionProvider  ← plan limits, upgrade sheet
                VoucherProvider     ← vouchers, activity log, sharing
                  MarketplaceProvider  ← listings, purchases, chat
```

`NotificationBridge` and `E2EEBridge` are render-null components that wire together realtime subscriptions and the vault's decrypted map — they live inside `AppRoutes` rather than inside individual pages.

### Database access rule

**All data mutations go through Supabase RPC functions (SECURITY DEFINER) — never via direct table writes from the frontend.** Only reads (`supabase.from(...).select(...)`) bypass this rule and then only where RLS enforces the policy. When adding a feature, write the RPC in a new `supabase-*.sql` file and call it from the context or page.

Supabase RPC always returns an array even for single rows; always access `data[0]` when expecting one record.

### i18n system (`src/lib/i18n.tsx`)

The entire app is bilingual (Hebrew / English). The source of truth is Hebrew; English is optional.

- All strings live in the flat `translations` object at the top of the file.
- Hebrew: `'key': 'טקסט'`
- English: `'key.en': 'Text'` (same key with `.en` suffix)
- Hook: `const { t, locale, dir } = useT()`
- If a key is missing, `t()` returns the key string itself — this causes visible broken UI.

**When adding any UI text:** add both the Hebrew entry and the `.en` entry to `translations` in `i18n.tsx`.

**Duplicate keys** (`'key': 'a', 'key': 'b'`) cause TypeScript error **TS1117** and break the Vercel build. Run `npm run build` before every push to catch this early.

### Variable-shadowing trap

Components that call `const { t } = useT()` must **never** use `t` as a loop/map variable name:

```tsx
// ❌ Breaks — `t` in the callback shadows the translation function
shareTokens.map(t => <div>{t.token}</div>)

// ✅ Correct
shareTokens.map(tok => <div>{tok.token}</div>)
```

### E2EE vault (`src/lib/e2ee.ts`, `src/contexts/E2EEContext.tsx`)

- Algorithm: AES-GCM-256 with PBKDF2 (100 000 iterations, SHA-256).
- Encrypted field format: `e2ee:<iv_base64>:<ciphertext_base64>`. Use `isEncryptedField()` to check.
- Vault metadata in `localStorage`: `gs_e2ee_salt`, `gs_e2ee_chk`, `gs_e2ee_hint`.
- Passphrase cached in `sessionStorage` (`gs_e2ee_session`) — survives page refresh within the tab only.
- `E2EEBridge` (render-null, in App.tsx) rebuilds the in-memory `decryptedMap` whenever the vault is unlocked or vouchers change.

### Animation (`src/components/AnimatedRoutes.tsx`)

RTL-aware tab sliding via Framer Motion. Tab order is defined in `TAB_ORDER` (index 0 = rightmost in RTL). Routes not in `TAB_ORDER` (e.g. `/checkout/:id`) are treated as deep pushes and get a subtle scale/fade instead of a slide.

### Opening animation (`src/intro/intro.html`, `public/intro.js`, `src/lib/intro.ts`)

- The logo draws itself in plain SVG + CSS, inlined into `index.html` by a small plugin in `vite.config.ts`, so it plays before the bundle has loaded. The shapes are traced from `public/logo.png`.
- `public/intro.js` runs before the first paint (a separate file because the CSP forbids inline scripts), applies the saved theme and sets `<html data-intro>`: `full` (first time on the device, or returning from a sign-in), `quick`, `done` (reload within 10 s) or `still` (reduced motion). Signed-out web visitors and `/s/`, `/gift/` get none.
- It leaves when the drawing is finished **and** nothing holds it. A state that should keep it up calls `useIntroHold(active, maxMs?)`; `GiftSmartSplash`, `PageSpinner` and the first voucher load do. There is no loading bar: while held, light runs along the logo's lines.
- `showIntro('full')` replays it when someone signs in inside the running app.

### Voucher-photo scanning

Two independent OCR paths behind the "scan photo" button in `VoucherForm.tsx`, gated on `isPro` from `useSubscription()`:

- **Everyone (free, unlimited)** — `src/lib/ocr.ts`'s `scanVoucherImageLocally`: Tesseract.js runs entirely client-side (WASM), no server call and no per-scan cost. The raw OCR text is run through the same free-text field extractor used for pasted SMS/email (`src/utils/smsExtractor.ts`'s `extractFromSMS`), including matching against the user's saved store list.
- **Pro only** — `src/lib/gemini.ts`'s `analyzeVoucherImage`: calls the `analyze-voucher` Supabase Edge Function (Gemini Vision, a paid API call), meaningfully more accurate on a hard photo (glare, an angle, an unusual font, a busy background).

### App-feel layer (touch, haptics, pull-to-refresh, shared-element transitions)

- **Touch basics** live in `src/index.css`: no tap-highlight flash, `user-select: none` on controls (opt back in with the `.selectable` class — voucher codes use it), `overscroll-behavior-y: contain` so Chrome's native pull-to-reload can't fire.
- **Haptics:** call `haptic('light' | 'success' | 'warning' | 'heavy')` from `src/lib/haptics.ts`. It uses `@capacitor/haptics` inside the iOS shell, the Vibration API on Android, and silently no-ops elsewhere. After pulling this change run `npm run ios:sync` (and `pod install`) on a Mac so the native plugin is linked.
- **Pull-to-refresh:** render `<PullToRefresh onRefresh={...} />` once inside a page that scrolls the window. It draws only a floating indicator (no wrapper/transform, so fixed modals keep working). Currently on Home, Vouchers, Archive and Marketplace.
- **Card → detail transitions** (`src/lib/viewTransition.ts`, `useViewTransitionNavigate`): put `data-vt-id="v:<id>"` (or `l:<id>`, `s:<path>`) on the card, `data-vt-hero="<same id>"` on the detail page's hero, and navigate with `goTo(path, { id })` / `goBack()`. Needs no router data-mode. Falls back to the framer route transition when View Transitions are unsupported or motion is reduced. Gotchas that cost time: (1) Chromium runs **no rAF callbacks** while the transition's update callback is pending, so anything it waits on must use timers/microtasks — hence `AnimatedRoutes`' `'vt'` mode with an exit that animates nothing; (2) a `view-transition-name` element is a backdrop root, so never name an ancestor of a `backdrop-filter` element; (3) lazy routes are preloaded (`routePreload.ts`) so the new page isn't captured as a Suspense spinner.
- **Bottom nav glass:** the frosted material is the `::before` layer of `.bottom-nav`, not the nav itself. The sliding pill has its own `backdrop-filter`, and in Chromium a backdrop-filter nested inside another one only blurs its parent, never the page — which is why the nav looked flat white off iPhone.

### Design language: Liquid Glass (`src/components/liquid-glass/`, skill: `.claude/skills/liquid-glass/`)

The UI's material is the open-source **Liquid Glass UI** kit (bilalgursen/liquid-glass, MIT): controls drawn in WebGL2 with real refraction, one verb per component (see the skill's "Pick by the verb" table). Without WebGL2, or before the first frame, every component shows its own plain frosted CSS look — add no fallbacks of your own.

- **Never edit files in `src/components/liquid-glass/`** — they are vendored byte-for-byte (excluded from eslint; `erasableSyntaxOnly` is off in `tsconfig.app.json` only because the kit uses constructor parameter properties). Customise through props, `className` (`bg-*`, `text-*`, sizes) and the `--glass-tint` variable. `@ui-sdk/*` are pinned to the exact beta the kit was written against: don't bump them blindly.
- **Use the app wrappers, not the raw kit, in feature code:** `ui/Button` (primary/danger = tinted brand glass, secondary = clear glass, ghost = quiet text; sizes `xs|sm|md|lg`; `tone="bg-* text-*"` for other tinted colours), `ui/TextField` (a `GlassInput`; use `onValueChange`, string values only), `ui/Select` (a `GlassSelect`; `ariaLabel` is required and kept sr-only), `ui/SortMenu` (a `GlassMenu` radio group for sort pickers), `ui/Switch`, `ui/Checkbox`, `ConfirmDialog` (a `GlassDialog` alert), `GlassTabs` for segmented controls / tab bars, `GlassInput` for hero fields (login), `BottomNav` (glass capsule + `GlassLens`). Action menus (e.g. the voucher page's ⋯ menu) use `GlassMenu` from `liquid-glass/glass-menu` directly. Do not add native `<select>` elements.
- **More wrappers in `components/ui/`:** `PasswordField` (TextField + show/hide eye; pass `show`/`onToggle`), `Slider` (kit `RangeSlider`, LTR, brand colour), `DateField` (typed `DD.MM.YYYY` — digits only, dots auto-inserted, 6 digits = DDMMYY — plus a glass calendar popover with a "Today" button; same `YYYY-MM-DD` value contract as `<input type="date">`; use it instead of any native date input, and `TextField type="time"` for the time part), `OperatorMenu` (GlassMenu picker for operator/links lists). Selectable chips are `Button size="xs"` toggling `variant` primary/secondary. Native `<textarea>`s remain (the kit has no multiline field) and keep the CSS glass-field look.
- **Modals unmount `BottomNav`:** the nav's glass views share the one WebGL engine and bleed through plain `role="dialog"` modals (it distorted the footer button of the add-voucher flow). `BottomNav` renders nothing while a modal is open (`useModalOpen`). Anything drawn in the popover top layer over other glass (e.g. the calendar) needs an opaque backing for the same reason.
- **Cohesion is off** (`src/lib/glassSetup.ts`): the engine melts nearby buttons together by screen position alone, so a button in a sheet was notched by one hidden under the sheet. Don't turn it back on.
- **No sideways scrolling:** glass canvases are larger than their control. `index.css` clips the x axis on `body` and on every `.overflow-y-auto`; a row that should scroll sideways needs an explicit `overflow-x-auto`. `TextField` with `w-full` shrinks inside flex rows (the raw kit field does not).
- **Item (product) vouchers:** list rows show the product name, not the balance — use `getItemLabel(v)` from `utils/helpers.ts` (`item_name`, or the legacy "📦 " notes prefix).
- **Toasts:** `import toast from '…/lib/toast'` — a `react-hot-toast`-compatible shim (`toast`, `.success`, `.error`, `.dismiss`, `.promise`, `{ icon, duration, action: { label, onAction } }`) over `GlassToaster`, mounted once in `App.tsx`. Prefer `action` for "Undo" instead of putting a button in the message.
- **Glass needs something to bend.** The page has soft colour washes (`--ambient-*` on `body`), cards stay solid. Clear glass over a flat panel reads grey → use `material="tinted"` + a `bg-*` class (what `ui/Button` does).
- **The glass reads colours from CSS, but `color` props on Switch/Checkbox take a literal hex** (they can't read `var(--…)`): the wrappers pick `BRAND_COLOR[theme]`.
- **Native fields:** every boxed `<input>/<textarea>/<select>` (class token `border`) gets the glass-field look from `index.css` automatically. The native input inside a `GlassInput` is excluded via `[data-glass-host]`.
- **Plain `<button>`s** get a CSS skin from `index.css` (lit top edge / frosted fill) — migrate real CTAs to `ui/Button` rather than adding more bare ones.
- **Modals/sheets:** `useBodyScrollLock` mirrors open modals on `<html data-modal-open>`, which hides the floating nav (so its glass can't bleed through). `BottomSheet` calls `followGlass()` on its panel when it slides.
- **Tailwind 4 notes:** `dark:` is bound to `[data-theme=dark]` (`@custom-variant`), not the OS preference. The `@theme inline` block maps utilities to the `--c-*` runtime tokens. Unlayered CSS in `index.css` beats utilities, so keep new component rules in `@layer components` when utilities must be able to override them.

### Network resilience (`src/lib/net.ts`, `VoucherContext`)

- supabase-js announces `SIGNED_IN` with a new user object on **every return to the foreground**. `AuthContext` keeps the old `user` reference when nothing changed (`sameAuthUser`); never call `setUser(session.user)` directly, or every effect keyed on `user` resets and downloads everything again.
- The Supabase client uses `fetchWithDeadline`: auth and REST calls are cut off (10–20 s) so one dead socket can't hold the auth lock and hang the app. Functions and storage have no limit.
- `runQuery()` in `VoucherContext` adds a timeout and a retry. Use it only for calls that are safe to repeat. `isNetworkError()` decides what is worth retrying: lost connections **and** an overloaded database (statement timeout `57014`, pool timeout `PGRST003`, 5xx…), which do carry a `code`.
- **Saving is device-first** (`src/lib/voucherQueue.ts`, tested): new vouchers and changes to them go to `localStorage` (`pending_adds_<uid>`, `pending_ops_<uid>`) and are sent by one worker, in order, until the server confirms, across restarts. `addVoucher` / `updateVoucher` wait 1.5 s for the answer, then report success anyway; a refusal within that time still reaches the form. New vouchers always carry a client-made UUID (`draftIdRef`), so sending one twice is harmless. There are no `local-…` voucher ids any more: use `queue.isPendingAdd(id)`.
- A list read from the server must go through `queue.overlay()` before it is shown, or unsent changes disappear from the screen. Never pass it cached rows of a pending voucher: being listed counts as proof of arrival.
- Changes to `code` / `cvv` / `is_e2ee` skip the queue and wait for the server, because re-keying the vault relies on that answer.
- The wallet id, stores, products and custom categories are cached per user (`vouchers_cache_meta_<uid>`, cleared on logout) and shown immediately; they are re-read after 10 minutes, and vouchers on returning to the app after a minute. `catalogStatus` / `reloadCatalog` drive the form's "list didn't load, tap to retry" row; a failed list is also retried by itself.

### Subscription / limits

Free plan: 25 vouchers, 5 shared, basic (Tesseract) photo scan — unlimited, 7-day activity history, no export, no push.
Pro plan: unlimited everything, including the more accurate Gemini-based smart photo scan (see "Voucher-photo scanning" above). The `isPremium` flag is admin-toggled via `get_premium_enabled` RPC and cached in `localStorage` (`gs_premium_enabled`). `openUpgradeSheet(reason)` from `useSubscription()` triggers the upsell UI.

### Profile caching

`AuthContext` caches the profile in `sessionStorage` (`gs_profile_<uid>`) so that `isAdmin` is available synchronously on the next page load without an extra round-trip.

### SQL migration files

All `supabase-*.sql` files at the repo root are incremental migration scripts. Apply them manually in the Supabase SQL Editor — there is no automated migration runner. Each new feature gets its own file.

Newer work (starting with the managed multi-voucher catalog, see `docs/ADD_MULTI_VOUCHER.md`) also lives under `supabase/migrations/<timestamp>_<name>.sql`, with a matching rollback script under `supabase/rollback/<timestamp>_<name>_down.sql` (deliberately NOT inside `supabase/migrations/`, so an automated runner — if one is ever adopted — can't auto-discover and apply the rollback as the next migration). Still applied manually, same as the root-level files.

## Known Challenges & Decisions

- **Tests cover pure logic only** (`npm run test`). Anything touching the UI or Supabase is verified by running `npm run build` (catches TS errors, including the TS1117 duplicate-key trap) and exercising the app in the browser.
- **All Supabase RPC functions are SECURITY DEFINER** to avoid RLS recursion issues with shared-wallet queries. Do not bypass this by switching to client-side table writes.
- **Hebrew is the UI default; RTL layout is assumed everywhere.** Use `dir="rtl"` or the `dir` value from `useLocale()` when rendering dynamic containers that must match locale.
- **Biometric is a local UI gate only**, not real auth. The Supabase session stays active; `BiometricGate` just blocks the UI until the platform authenticator succeeds.
- **MarketplaceContext has a 60-second TTL cache** (`CACHE_TTL_MS`) for `listings`, `myListings`, and `myPurchases` to avoid re-fetching on every tab switch.
- **GiftPage and SharedVoucherPage are fully public** (no auth required). They are registered outside `AppRoutes` in `App.tsx` and must not import anything from `VoucherProvider` or `MarketplaceProvider`.
- **Gemini vision analysis** is proxied through a Supabase Edge Function (`analyze-voucher`) so the API key is never exposed to the browser. Call it via `supabase.functions.invoke('analyze-voucher', ...)`.
