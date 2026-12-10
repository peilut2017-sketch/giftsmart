# GiftSmart MCP App server

Remote MCP server (Cloudflare Workers, Streamable HTTP at `/mcp`) that serves the user's
GiftSmart wallet **and** an interactive Hebrew/RTL UI (an MCP App, `ui://giftsmart/wallet.html`)
inside Claude. The website is unchanged; this is an additional channel on the same Supabase data.

> Status: **Stage A (read-only).** Full install/deploy instructions come with Stage C.

## Rules this server follows

- Every Supabase request carries the **user's own access token**, so the existing RLS applies.
  There is no `service_role` key anywhere in this project.
- Voucher codes/CVVs never appear in tool results the model sees. `list_vouchers` returns a masked
  hint only; the full value is fetched by the UI through an **app-only** tool.
- End-to-end encrypted vouchers: the server returns ciphertext untouched. Unlocking and decrypting
  happen in the iframe with WebCrypto (recovery phrase or login password); the key stays in memory.

## Layout

| Path | What |
|---|---|
| `src/worker.ts` | Worker entry: `/health`, `/mcp` (+ bearer check, CORS allow-list for local dev) |
| `src/server.ts` | Tools + the `ui://` resource |
| `src/vouchers.ts` | Pure logic (filters, sorting, expiry bands, masking) — unit tested |
| `src/supabase.ts` | Tiny PostgREST client (user JWT) |
| `ui/` | The wallet UI (React, built into ONE html file by `vite-plugin-singlefile`) |
| `ui/vault.ts` | E2EE unlock/decrypt; imports the site's own `src/lib/e2ee.ts` so the format cannot drift |
| `test/mock-supabase.ts` | Local fake Supabase with invented vouchers + a real vault, for credential-free testing |

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars        # then edit (see below)
npm run dev                           # builds the UI, runs the Worker on :8787
npm test && npm run typecheck
```

Credential-free run against the mock:

```bash
npx tsx test/mock-supabase.ts         # writes test/.mock-fixture.json (token, phrase, password), serves :54399
# .dev.vars: SUPABASE_URL=http://127.0.0.1:54399, SUPABASE_ANON_KEY=x, ALLOW_DEV_TOKEN=true,
#            DEV_JWT=<token from the fixture>, CORS_ORIGINS=http://localhost:8080
```

Test in the reference host (`basic-host` from `modelcontextprotocol/ext-apps`):
`SERVERS='["http://127.0.0.1:8787/mcp"]' bun serve.ts`, open http://localhost:8080, pick `list_vouchers`, **Call Tool**.

`ALLOW_DEV_TOKEN` / `DEV_JWT` exist only so `basic-host` (which has no OAuth) can reach the server
with a *test user's* token. Never set them in production.
