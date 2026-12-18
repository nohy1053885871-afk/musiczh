import { Hono } from 'hono'
import adminStats from '../../routes/adminStats.js'
import adminFailures from '../../routes/adminFailures.js'
import adminSuccesses from '../../routes/adminSuccesses.js'
import adminVisitors from '../../routes/adminVisitors.js'
import adminUploads from '../../routes/adminUploads.js'
import adminDownloads from '../../routes/adminDownloads.js'

export const reports = new Hono()
reports.route('/api/admin/stats', adminStats)
reports.route('/api/admin/failures', adminFailures)
reports.route('/api/admin/successes', adminSuccesses)
reports.route('/api/admin/visitors', adminVisitors)
reports.route('/api/admin/uploads', adminUploads)
reports.route('/api/admin/downloads', adminDownloads)
