import { Hono } from 'hono'
import { getOverviewBundle,subscribeOverview,releaseOverviewSubscription } from '../lib/overview/client.js'
import { requireAdmin } from '../middleware/auth.js'
import { parseTimeRange } from '../lib/timeRange.js'

const adminOverview = new Hono()
adminOverview.use('*', requireAdmin)

adminOverview.get('/overview-bundle', async (c) => {
  const { from, to, range } = parseTimeRange(c)
  const asyncRead = c.req.header('prefer') === 'respond-async'
  const refresh = c.req.query('refresh') === '1' && (!asyncRead || c.req.header('cache-control') === 'no-cache')
  const fromQuery = c.req.query('from')
  const toQuery = c.req.query('to')
  const cacheKey = fromQuery || toQuery
    ? `custom:${from}:${to}`
    : `preset:${range}`
  const subscription = c.req.header('x-report-subscription')
  subscribeOverview(cacheKey,(c as any).get('admin').uid,subscription)
  try {
    const task = getOverviewBundle(
      { from, to, range },
      { cacheKey, refresh },
    )
    let timer: NodeJS.Timeout | undefined
    const bundle = await (asyncRead ? Promise.race([
      task, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null),1200) }),
    ]) : task).finally(() => clearTimeout(timer))
    if (!bundle) return c.json({ status:'processing' },202,{ 'Retry-After':'1' })
    releaseOverviewSubscription(cacheKey)
    const serializeStarted = performance.now()
    const body = JSON.stringify(bundle)
    console.log(JSON.stringify({
      type: 'overview_bundle_serialize', key: cacheKey,
      serialization_ms: Math.round(performance.now() - serializeStarted),
      response_bytes: Buffer.byteLength(body),
    }))
    return c.body(body, 200, { 'Content-Type': 'application/json; charset=UTF-8' })
  } catch (error) {
    releaseOverviewSubscription(cacheKey)
    console.error('[overview-bundle] failed', error)
    return c.json({ error: 'overview_bundle_failed' }, 503)
  }
})

export default adminOverview
