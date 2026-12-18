import { reports } from './routes.js'

process.on('message', async (message: { type?: string; url: string; cookie: string }) => {
  if (message?.type !== 'report_request') return
  const { url, cookie } = message
  try {
    const response = await reports.request(url, { headers: { cookie } })
    const body = await response.text()
    const reply = Buffer.byteLength(body) > 8 * 1024 * 1024
      ? { status: 413, body: '{"error":"report_too_large"}' }
      : { status: response.status, body }
    process.send?.({ type: 'report_result', ...reply })
  } catch {
    process.send?.({ type: 'report_result', status: 503, body: '{"error":"report_failed"}' })
  }
})
process.on('disconnect', () => process.exit(0))
