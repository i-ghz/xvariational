import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serve } from '@hono/node-server'
import { start, snapshot, historyFor } from './polymarket.js'
import { getData as variational } from './variational.js'

const app = new Hono()
const started = Date.now()

app.use('*', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'] }))

app.get('/health', (c) => c.json({ ok: true, uptime: Math.round((Date.now() - started) / 1000) }))

app.get('/polymarket', (c) => {
  const snap = snapshot()
  c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=120')
  return c.json(snap, snap.ok ? 200 : 503)
})

app.get('/polymarket/history/:fdv', (c) => {
  c.header('Cache-Control', 'public, max-age=300')
  return c.json({ fdv: Number(c.req.param('fdv')), points: historyFor(c.req.param('fdv')) })
})

const CACHE = 'public, max-age=60, stale-while-revalidate=120'
const unavailable = (c, r) => (c.header('Cache-Control', 'no-store'), c.json({ ok: false, error: 'variational unavailable', detail: r.error }, 503))

app.get('/variational/stats', async (c) => {
  const r = await variational()
  c.header('Cache-Control', CACHE)
  if (!r.ok) return unavailable(c, r)
  return c.json({ ok: true, updatedAt: r.updatedAt, stale: r.stale, ...r.data.stats })
})

// Revue de securite du 12/12 : la liste complete etait re-serialisee a chaque appel, sans
// limite de debit. Le corps complet est maintenant fabrique une fois par mise a jour des
// donnees, `limit` est borne, et chaque IP a un plafond par minute.
const MAX_LIMIT = 1000
let fullBody = { key: null, text: '' }
const hits = new Map()
function allow(ip, max = 120, windowMs = 60_000) {
  const now = Date.now()
  const h = hits.get(ip)
  if (!h || h.until < now) {
    if (hits.size > 20_000) for (const [k, v] of hits) if (v.until < now) hits.delete(k)
    hits.set(ip, { n: 1, until: now + windowMs })
    return true
  }
  h.n++
  return h.n <= max
}
// Derriere Traefik : la derniere adresse de X-Forwarded-For est celle que Traefik a vue.
const clientIp = (c) => (c.req.header('x-forwarded-for') || '').split(',').pop().trim() || 'unknown'

app.get('/variational/markets', async (c) => {
  if (!allow(clientIp(c))) return (c.header('Retry-After', '60'), c.json({ ok: false, error: 'too many requests' }, 429))
  const r = await variational()
  c.header('Cache-Control', CACHE)
  if (!r.ok) return unavailable(c, r)
  const all = r.data.markets
  const asked = Math.floor(Number(c.req.query('limit')))
  const limit = Math.min(asked > 0 ? asked : all.length, MAX_LIMIT)
  if (limit >= all.length) {
    const key = `${r.updatedAt}|${r.stale}|${all.length}`
    if (fullBody.key !== key) fullBody = { key, text: JSON.stringify({ ok: true, updatedAt: r.updatedAt, stale: r.stale, count: all.length, markets: all }) }
    c.header('Content-Type', 'application/json; charset=UTF-8')
    return c.body(fullBody.text)
  }
  return c.json({ ok: true, updatedAt: r.updatedAt, stale: r.stale, count: all.length, markets: all.slice(0, limit) })
})

app.get('/variational/markets/:ticker', async (c) => {
  const r = await variational()
  c.header('Cache-Control', CACHE)
  if (!r.ok) return unavailable(c, r)
  const t = c.req.param('ticker').toUpperCase()
  const m = r.data.markets.find((x) => x.ticker === t || x.ticker === `${t}-PERP`)
  if (!m) return c.json({ ok: false, error: 'market not found' }, 404)
  return c.json({ ok: true, updatedAt: r.updatedAt, stale: r.stale, market: m })
})

const port = Number(process.env.PORT || 3000)
start().then(() => {
  serve({ fetch: app.fetch, port, hostname: '0.0.0.0' })
  console.log(`[xvariational] listening on :${port}`)
})
