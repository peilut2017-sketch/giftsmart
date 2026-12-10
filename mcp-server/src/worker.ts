import { createMcpHandler } from '@modelcontextprotocol/server'
import walletHtml from '../dist/mcp-app.html'
import { createServer } from './server'
import type { Env } from './supabase'

function cors(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get('Origin')
  const allowed = (env.CORS_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  // Claude calls this server from Anthropic's backend (no CORS). Browsers (basic-host in
  // local development) only get through when their origin is explicitly allow-listed.
  if (!origin || !allowed.includes(origin)) return {}
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'mcp-session-id',
    Vary: 'Origin',
  }
}

function bearer(request: Request, env: Env): string | null {
  const h = request.headers.get('Authorization')
  const m = h && /^Bearer\s+(.+)$/i.exec(h)
  if (m) return m[1]
  // Local development only: lets the OAuth-less basic-host reach the server with a test user's token.
  if (env.ALLOW_DEV_TOKEN === 'true' && env.DEV_JWT) return env.DEV_JWT
  return null
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const extra = cors(request, env)

    if (url.pathname === '/health') {
      return Response.json({ ok: true, service: 'giftsmart-mcp' })
    }
    if (url.pathname !== '/mcp') return new Response('Not found', { status: 404 })

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: extra })

    const token = bearer(request, env)
    if (!token) {
      // OAuth discovery (protected-resource metadata) is added together with the auth step.
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer', ...extra },
      })
    }

    const handler = createMcpHandler(() => createServer({ env, token, html: walletHtml }))
    const res = await handler.fetch(request, { authInfo: { token, clientId: 'claude', scopes: [] } })
    const out = new Response(res.body, res)
    for (const [k, v] of Object.entries(extra)) out.headers.set(k, v)
    return out
  },
}
