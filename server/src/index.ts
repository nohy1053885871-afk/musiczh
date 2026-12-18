import { reportLogPath } from './lib/reports/logPath.js'
import { startReportMaintenance } from './lib/reports/maintenance.js'
import { reportGateway } from './lib/reports/gateway.js'
import 'dotenv/config'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { serve } from '@hono/node-server'

import trackRouter from './routes/track.js'
import adminAuth from './routes/adminAuth.js'
import adminOverview from './routes/adminOverview.js'
import adminFeatureFlags from './routes/adminFeatureFlags.js'
import adminFooterHoverCard from './routes/adminFooterHoverCard.js'
import publicConfig from './routes/publicConfig.js'
import adminSiteAccess from './routes/adminSiteAccess.js'
import internalSiteAccess from './routes/internalSiteAccess.js'
import publicRestrictedPage from './routes/publicRestrictedPage.js'
import { startOverviewRollupTimer } from './lib/overview/client.js'
import { rateLimit } from './middleware/ratelimit.js'
import { cloudflareOriginGate } from './middleware/cloudflareOrigin.js'
import { seedAdmin } from './seed/admin.js'
import { startRetentionCron, runRetention } from './lib/retention.js'

seedAdmin()

const app = new Hono()

// Cloudflare Tunnel 专用 Host 必须先完成源站密钥校验，避免公开 Tunnel 绕过 nginx。
app.use('*', cloudflareOriginGate)

// sleepno.cn nginx Lua 请求策略；放在 logger 前，避免每个静态资源产生一条 API 日志。
// 同一内部接口依次判定旧域临时跳转与既有 IP 访问控制。
app.route('/internal/site-access-check', internalSiteAccess)
const logRequest = logger()
app.use('*', async (c, next) => {
  if (!c.req.path.startsWith('/api/admin/')) return logRequest(c, next)
  const path = reportLogPath(new URL(c.req.url))
  const start = performance.now()
  console.log('<--', c.req.method, path)
  await next()
  console.log('-->', c.req.method, path, c.res.status, Math.round(performance.now() - start) + 'ms')
})

const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

app.use(
  '*',
  cors({
    origin: (origin) => {
      if (!origin) return ''
      if (allowedOrigins.length === 0) return origin
      return allowedOrigins.includes(origin) ? origin : ''
    },
    credentials: true,
    allowMethods: ['GET', 'POST', 'PUT', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  }),
)

app.get('/api/health', (c) => c.json({ ok: true, ts: Date.now() }))
app.route('/api/config', publicConfig)

// 受限页读取辅助文案并记录曝光；生产 nginx 仅豁免这个精确路径。
app.use('/api/restricted-page', rateLimit)
app.route('/api/restricted-page', publicRestrictedPage)

// 公开埋点入口（带限流）
app.use('/api/track', rateLimit)
app.route('/api/track', trackRouter)

// 管理后台 API
app.route('/api/admin', adminAuth)
app.route('/api/admin/stats', adminOverview)
app.route('/api/admin', reportGateway)
app.route('/api/admin/feature-flags', adminFeatureFlags)
app.route('/api/admin/footer-hover-card', adminFooterHoverCard)
app.route('/api/admin/site-access', adminSiteAccess)

// 启动时执行一次保留策略 + 安排每日 cron
runRetention()
startRetentionCron()
startOverviewRollupTimer()
startReportMaintenance()

const port = Number(process.env.PORT ?? 8787)
serve({ fetch: app.fetch, port, hostname: process.env.LISTEN_HOST }, (info) => {
  console.log(`[server] listening on http://127.0.0.1:${info.port}`)
})
