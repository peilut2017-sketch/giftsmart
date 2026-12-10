import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server'
import { McpServer, type CallToolResult, type ReadResourceResult } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { select, rpc, jwtSub, SupabaseError, type Env } from './supabase'
import { VOUCHER_COLUMNS, digest, israelToday, listVouchers, type VoucherRow } from './vouchers'

export const WALLET_URI = 'ui://giftsmart/wallet.html'

export interface ServerDeps {
  env: Env
  /** The signed-in user's Supabase access token. */
  token: string
  /** The bundled single-file UI. */
  html: string
}

function fail(e: unknown): CallToolResult {
  if (e instanceof SupabaseError && (e.status === 401 || e.status === 403)) {
    return { isError: true, content: [{ type: 'text', text: 'The GiftSmart session expired or was rejected. Ask the user to reconnect the GiftSmart connector in Claude.' }] }
  }
  const msg = e instanceof Error ? e.message : String(e)
  return { isError: true, content: [{ type: 'text', text: `GiftSmart request failed: ${msg}` }] }
}

/** Wrap kinds the iframe can actually open (passkey PRF and device keys are bound to the website origin / browser). */
const USABLE_WRAPS = new Set(['password', 'recovery'])

interface VaultBundleRow {
  vault_salt: string | null
  vault_check: string | null
  vault_version?: number
  wraps?: Array<{ method: string; slot_id: string; wrapped_mk: string; kdf: Record<string, unknown> }>
}

export function createServer({ env, token, html }: ServerDeps): McpServer {
  const server = new McpServer({ name: 'giftsmart', version: '0.1.0' })

  registerAppTool(server, 'list_vouchers', {
    title: 'List vouchers',
    description:
      "Show the user's GiftSmart voucher / gift-card wallet as an interactive list. " +
      'Use when the user asks what vouchers or gift cards they have, how much balance is left, ' +
      'what is expiring soon, or wants to look at archived vouchers. ' +
      'filter: "active" (not archived, default), "expiring_soon" (expires within 14 days), "archived", or "all". ' +
      'sort_by: "expiry" (soonest first, default) or "balance" (largest first). ' +
      'search matches store name, item, tags, categories. ' +
      'Read-only. Voucher codes are never returned to you; the user reveals them inside the UI.',
    inputSchema: z.object({
      filter: z.enum(['active', 'expiring_soon', 'archived', 'all']).default('active'),
      sort_by: z.enum(['expiry', 'balance']).default('expiry'),
      descending: z.boolean().optional().describe('Reverse the sort order.'),
      search: z.string().max(100).optional(),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    _meta: { ui: { resourceUri: WALLET_URI } },
  }, async (args): Promise<CallToolResult> => {
    try {
      const rows = await select<VoucherRow>(env, token, 'vouchers',
        `select=${VOUCHER_COLUMNS}&order=is_archived.asc,expiry_date.asc.nullslast&limit=1000`)
      const opts = { filter: args.filter, sort_by: args.sort_by, descending: args.descending, search: args.search, limit: args.limit }
      const res = listVouchers(rows, opts, israelToday())
      return {
        content: [{ type: 'text', text: digest(res, opts) }],
        structuredContent: {
          ...res,
          query: { filter: args.filter, sort_by: args.sort_by, descending: args.descending ?? false, search: args.search ?? '', limit: args.limit },
          today: israelToday(),
          app_url: env.APP_URL ?? null,
        },
      }
    } catch (e) {
      return fail(e)
    }
  })

  // App-only: the model can neither see nor call these (visibility: ['app']).
  registerAppTool(server, 'get_voucher_secret', {
    title: 'Reveal voucher code',
    description:
      'UI-only. Returns the code and CVV of one voucher so the wallet UI can show it after the user taps "show code". ' +
      'For end-to-end encrypted vouchers the values are ciphertext that only the UI can decrypt.',
    inputSchema: z.object({ id: z.string().uuid() }),
    _meta: { ui: { resourceUri: WALLET_URI, visibility: ['app'] } },
  }, async ({ id }): Promise<CallToolResult> => {
    try {
      const rows = await select<{ id: string; code: string | null; cvv: string | null; is_e2ee: boolean | null }>(
        env, token, 'vouchers', `select=id,code,cvv,is_e2ee&id=eq.${id}&limit=1`)
      const r = rows[0]
      if (!r) return { isError: true, content: [{ type: 'text', text: 'Voucher not found.' }] }
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { id: r.id, is_e2ee: r.is_e2ee === true, code: r.code, cvv: r.cvv },
      }
    } catch (e) {
      return fail(e)
    }
  })

  registerAppTool(server, 'get_vault_bundle', {
    title: 'Get vault unlock data',
    description:
      'UI-only. Returns the encrypted vault key wraps (ciphertext, never the key) so the UI can unlock the user\'s ' +
      'end-to-end encrypted vault locally with a recovery phrase or password.',
    inputSchema: z.object({}),
    _meta: { ui: { resourceUri: WALLET_URI, visibility: ['app'] } },
  }, async (): Promise<CallToolResult> => {
    try {
      const raw = await rpc<VaultBundleRow | VaultBundleRow[] | null>(env, token, 'get_vault_bundle')
      const b = Array.isArray(raw) ? raw[0] : raw
      const userId = jwtSub(token)
      if (!b || !b.vault_check) {
        return { content: [{ type: 'text', text: 'no vault' }], structuredContent: { has_vault: false, user_id: userId } }
      }
      const wraps = (b.wraps ?? [])
      const doors = {
        password: wraps.some(w => w.method === 'password'),
        recovery: wraps.some(w => w.method === 'recovery'),
        prf: wraps.some(w => w.method === 'prf'),
        device: wraps.some(w => w.method === 'device'),
      }
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          has_vault: true,
          user_id: userId,
          vault_check: b.vault_check,
          vault_salt: b.vault_salt,
          vault_version: b.vault_version ?? 2,
          doors,
          wraps: wraps.filter(w => USABLE_WRAPS.has(w.method)),
        },
      }
    } catch (e) {
      return fail(e)
    }
  })

  registerAppResource(server, 'GiftSmart wallet', WALLET_URI, { mimeType: RESOURCE_MIME_TYPE },
    async (): Promise<ReadResourceResult> => ({
      contents: [{
        uri: WALLET_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: html,
        _meta: {
          ui: {
            // The iframe cannot reach Supabase or anything else; only the Heebo web font is allowed.
            csp: {
              resourceDomains: ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'],
            },
            permissions: { clipboardWrite: {} },
            prefersBorder: false,
            ...(env.MCP_UI_DOMAIN ? { domain: env.MCP_UI_DOMAIN } : {}),
          },
        },
      }],
    }))

  return server
}
