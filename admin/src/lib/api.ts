// 管理后台 API 封装：所有请求自动带 cookie；401 自动抛 UnauthorizedError 由路由捕获

import type {
  ButtonsResp,
  CreateIpRuleInput,
  DevicesResp,
  FormatDistributionResp,
  FooterHoverCardConfig,
  FooterHoverCardInput,
  FunnelResp,
  HomepageGuidanceFlag,
  LegacyDomainRedirectFlag,
  HomepageAnnouncementInput,
  HomepageAnnouncementSite,
  HomepageAnnouncementConfig,
  HomepageAnnouncementsResponse,
  OverviewBundleResp,
  OverviewResp,
  PerfResp,
  PerfTimeseriesResp,
  QqInstallerLinkConfig,
  QqInstallerLinkInput,
  QqInstallerLinksResponse,
  QqInstallerLinkSite,
  RestrictedPageConfigInput,
  SiteAccessSnapshot,
  TimeseriesResp,
  UpdateIpRuleInput,
} from './api-overview-types'
import type {
  DownloadDetail,
  DownloadsResp,
  FailureDetail,
  FailuresResp,
  SuccessDetail,
  SuccessesResp,
  UploadDetail,
  UploadsByFormatResp,
  UploadsResp,
  UploadStatus,
  UploadsTimeseriesResp,
  VisitorDetail,
  VisitorsResp,
} from './api-record-types'

export type * from './api-overview-types'
export type * from './api-record-types'

export class UnauthorizedError extends Error {
  constructor() { super('unauthorized') }
}
export class ApiError extends Error {
  status: number
  detail?: unknown
  constructor(status: number, message: string, detail?: unknown) {
    super(message)
    this.status = status
    this.detail = detail
  }
}

const BASE = '/api'
export const refreshedReports = new WeakSet<AbortSignal>()

async function request<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers)
  const isFormData = typeof FormData !== 'undefined' && init?.body instanceof FormData
  if (!isFormData && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  const signal = init?.signal
  let subscription: string | undefined
  const cancel = () => {
    if (subscription) void fetch(`${BASE}/admin/report-cancel`, {
      method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription }),
    }).catch(() => {})
  }
  if (/^\/admin\/(stats|visitors|uploads|downloads|successes|failures)(?:[/?]|$)/.test(path)) {
    headers.set('Prefer', 'respond-async')
    if (signal) {
      subscription = globalThis.crypto.randomUUID()
      headers.set('X-Report-Subscription', subscription)
      signal.addEventListener('abort', cancel, { once: true })
    }
    if ((init?.signal && refreshedReports.has(init.signal)) || path.includes('refresh=1')) {
      headers.set('Cache-Control', 'no-cache')
    }
  }
  const fetchOnce = () => fetch(`${BASE}${path}`, {
    ...init,
    credentials: 'same-origin',
    headers,
  })
  let res: Response
  try {
    res = await fetchOnce()
  headers.delete('Cache-Control')
  while (res.status === 202 && res.headers.has('Retry-After')) {
    await new Promise(resolve => setTimeout(resolve, 1000))
    res = await fetchOnce()
    }
  } finally { signal?.removeEventListener('abort', cancel) }
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) {
    let detail: unknown = undefined
    try { detail = await res.json() } catch { /* ignore */ }
    throw new ApiError(res.status, `HTTP ${res.status}`, detail)
  }
  return res.json() as Promise<T>
}

function buildQuery(params: Record<string, unknown>): string {
  const q = new URLSearchParams()
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
  })
  return q.toString()
}

export const api = {
  me: () => request<{ uid: number; username: string }>('/admin/me'),
  login: (username: string, password: string) =>
    request<{ ok: true; username: string }>('/admin/login', {
      method: 'POST', body: JSON.stringify({ username, password }),
    }),
  logout: () => request<{ ok: true }>('/admin/logout', { method: 'POST' }),

  homepageGuidanceFlag: () =>
    request<HomepageGuidanceFlag>('/admin/feature-flags/homepage-guidance'),
  updateHomepageGuidanceFlag: (enabled: boolean) =>
    request<HomepageGuidanceFlag>('/admin/feature-flags/homepage-guidance', {
      method: 'PUT', body: JSON.stringify({ enabled }),
    }),
  legacyDomainRedirectFlag: () =>
    request<LegacyDomainRedirectFlag>(
      '/admin/feature-flags/legacy-domain-redirect',
    ),
  updateLegacyDomainRedirectFlag: (enabled: boolean) =>
    request<LegacyDomainRedirectFlag>(
      '/admin/feature-flags/legacy-domain-redirect',
      { method: 'PUT', body: JSON.stringify({ enabled }) },
    ),
  homepageAnnouncements: () =>
    request<HomepageAnnouncementsResponse>(
      '/admin/feature-flags/homepage-announcements',
    ),
  updateHomepageAnnouncement: (
    siteHost: HomepageAnnouncementSite,
    input: HomepageAnnouncementInput,
  ) => request<HomepageAnnouncementConfig>(
    `/admin/feature-flags/homepage-announcements/${encodeURIComponent(siteHost)}`,
    { method: 'PUT', body: JSON.stringify(input) },
  ),
  qqInstallerLinks: () =>
    request<QqInstallerLinksResponse>(
      '/admin/feature-flags/qq-installer-links',
    ),
  updateQqInstallerLink: (
    siteHost: QqInstallerLinkSite,
    input: QqInstallerLinkInput,
  ) => request<QqInstallerLinkConfig>(
    `/admin/feature-flags/qq-installer-links/${encodeURIComponent(siteHost)}`,
    { method: 'PUT', body: JSON.stringify(input) },
  ),
  footerHoverCard: () =>
    request<FooterHoverCardConfig>('/admin/footer-hover-card'),
  updateFooterHoverCard: (input: FooterHoverCardInput) => {
    const form = new FormData()
    form.set('enabled', String(input.enabled))
    form.set('label', input.label)
    form.set('removeImage', String(input.removeImage))
    if (input.image) form.set('image', input.image, input.image.name)
    return request<FooterHoverCardConfig>('/admin/footer-hover-card', {
      method: 'PUT',
      body: form,
    })
  },
  siteAccess: () => request<SiteAccessSnapshot>('/admin/site-access'),
  ensureCurrentIpRule: () =>
    request<SiteAccessSnapshot>('/admin/site-access/ip-rules/current', { method: 'POST' }),
  createIpRule: (input: CreateIpRuleInput) =>
    request<SiteAccessSnapshot>('/admin/site-access/ip-rules', {
      method: 'POST', body: JSON.stringify(input),
    }),
  updateIpRule: (id: number, input: UpdateIpRuleInput) =>
    request<SiteAccessSnapshot>(`/admin/site-access/ip-rules/${id}`, {
      method: 'PATCH', body: JSON.stringify(input),
    }),
  deleteIpRule: (id: number) =>
    request<SiteAccessSnapshot>(`/admin/site-access/ip-rules/${id}`, { method: 'DELETE' }),
  updateSiteAccessMode: (enabled: boolean) =>
    request<SiteAccessSnapshot>('/admin/site-access/mode', {
      method: 'PUT', body: JSON.stringify({ enabled }),
    }),
  updateRestrictedPage: (input: RestrictedPageConfigInput) =>
    request<SiteAccessSnapshot>('/admin/site-access/restricted-page', {
      method: 'PUT', body: JSON.stringify(input),
    }),

  overview: (rangeQuery: string) => request<OverviewResp>(`/admin/stats/overview?${rangeQuery}`),
  overviewBundle: (rangeQuery: string, refresh = false, signal?: AbortSignal) =>
    request<OverviewBundleResp>(
      `/admin/stats/overview-bundle?${rangeQuery}${refresh ? '&refresh=1' : ''}`,
      { signal },
    ),
  perf: (rangeQuery: string, signal?: AbortSignal) => request<PerfResp>(`/admin/stats/perf?${rangeQuery}`, { signal }),
  perfTimeseries: (rangeQuery: string, signal?: AbortSignal) => request<PerfTimeseriesResp>(`/admin/stats/perf-timeseries?${rangeQuery}`, { signal }),
  funnel: (rangeQuery: string) => request<FunnelResp>(`/admin/stats/funnel?${rangeQuery}`),
  buttons: (rangeQuery: string, signal?: AbortSignal) => request<ButtonsResp>(`/admin/stats/buttons?${rangeQuery}`, { signal }),
  timeseries: (rangeQuery: string, metric: string) =>
    request<TimeseriesResp>(`/admin/stats/timeseries?${rangeQuery}&metric=${metric}`),
  formatDistribution: (rangeQuery: string, signal?: AbortSignal) =>
    request<FormatDistributionResp>(`/admin/stats/format-distribution?${rangeQuery}`, { signal }),
  devices: (rangeQuery: string) => request<DevicesResp>(`/admin/stats/devices?${rangeQuery}`),

  failures: (params: {
    page?: number; size?: number; stage?: string; code?: string;
    q?: string; ext?: string; from?: number; to?: number; range?: string
  }, signal?: AbortSignal) => request<FailuresResp>(`/admin/failures?${buildQuery(params)}`, { signal }),
  failureDetail: (id: number) => request<FailureDetail>(`/admin/failures/${id}`),
  successes: (params: {
    page?: number; size?: number; stage?: string;
    q?: string; ext?: string; from?: number; to?: number; range?: string
  }, signal?: AbortSignal) => request<SuccessesResp>(`/admin/successes?${buildQuery(params)}`, { signal }),
  successDetail: (id: number) => request<SuccessDetail>(`/admin/successes/${id}`),
  visitors: (params: {
    page?: number; size?: number; q?: string;
    browser?: string; os?: string; device_type?: string; channel?: string;
    from?: number; to?: number; range?: string
  }, signal?: AbortSignal) => request<VisitorsResp>(`/admin/visitors?${buildQuery(params)}`, { signal }),
  visitorDetail: (id: string) => request<VisitorDetail>(`/admin/visitors/${encodeURIComponent(id)}`),
  uploads: (params: {
    page?: number; size?: number; type?: 'attempt' | 'reject';
    reason?: string; status?: UploadStatus; ext?: string; q?: string;
    from?: number; to?: number; range?: string
  }, signal?: AbortSignal) => request<UploadsResp>(`/admin/uploads?${buildQuery(params)}&include_aggregates=0`, { signal }),
  uploadDetail: (id: number) => request<UploadDetail>(`/admin/uploads/${id}`),
  uploadsTimeseries: (rangeQuery: string, signal?: AbortSignal) =>
    request<UploadsTimeseriesResp>(`/admin/uploads/timeseries?${rangeQuery}`, { signal }),
  uploadsByFormat: (rangeQuery: string, signal?: AbortSignal) =>
    request<UploadsByFormatResp>(`/admin/uploads/by-format?${rangeQuery}`, { signal }),
  downloads: (params: {
    page?: number; size?: number; type?: 'done' | 'fail';
    kind?: 'single' | 'all_separate' | 'zip';
    ext?: string; q?: string; from?: number; to?: number; range?: string
  }, signal?: AbortSignal) => request<DownloadsResp>(`/admin/downloads?${buildQuery(params)}&include_aggregates=0`, { signal }),
  downloadDetail: (id: number) => request<DownloadDetail>(`/admin/downloads/${id}`),
}
