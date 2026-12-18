// 保留诊断所需的报表和时间范围；文件名搜索、访客标识与详情 ID 不进日志。
export function reportLogPath(url: URL) {
  const parts = url.pathname.split('/')
  const [, , , family, detail] = parts
  const listFamilies = ['visitors', 'uploads', 'downloads', 'successes', 'failures']
  if (listFamilies.includes(family) && detail && !(family === 'uploads' && ['timeseries', 'by-format'].includes(detail))) {
    return '/api/admin/' + family + '/item'
  }
  const preset = url.searchParams.get('range')
  if (preset && ['today', '7d', '30d', '90d', '365d'].includes(preset)) return url.pathname + '?range=' + preset
  if (url.searchParams.has('from') || url.searchParams.has('to')) return url.pathname + '?range=custom'
  return url.pathname
}
