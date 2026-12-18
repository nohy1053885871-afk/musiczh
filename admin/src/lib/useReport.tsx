import { createContext, useContext, useEffect, useRef, useState, type DependencyList } from 'react'
import { Alert, Button } from 'antd'
import { ApiError, UnauthorizedError, refreshedReports } from './api'

export const ReportVisibility = createContext(true)

export function ReportFailure({ error, retry }: { error: string | null; retry: () => void }) {
  return error ? <Alert type="error" showIcon message={error}
    description="当前条件的数据尚未更新。" action={<Button size="small" onClick={retry}>重试</Button>} /> : null
}

export function useReport<T,>(
  read: (signal: AbortSignal) => Promise<T>,
  apply: (data: T) => void,
  deps: DependencyList,
  refreshKey = 0,
) {
  const visible = useContext(ReportVisibility)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const lastRefresh = useRef({ revision, refreshKey })
  const callbacks = useRef({ read, apply })
  callbacks.current = { read, apply }
  useEffect(() => {
    if (!visible) return
    const controller = new AbortController()
    if (revision !== lastRefresh.current.revision || refreshKey !== lastRefresh.current.refreshKey) {
      refreshedReports.add(controller.signal)
      lastRefresh.current = { revision, refreshKey }
    }
    const current = callbacks.current
    setLoading(true)
    setError(null)
    const timer = setTimeout(async () => {
      try {
        const data = await current.read(controller.signal)
        if (!controller.signal.aborted) current.apply(data)
      } catch (error) {
        if (controller.signal.aborted) return
        const text = error instanceof UnauthorizedError ? '登录已过期，请重新登录'
          : error instanceof ApiError && error.status === 503 ? '报表任务繁忙，请稍后刷新'
            : error instanceof ApiError && error.status === 413 ? '结果过大，请缩短时间范围或增加筛选条件'
              : '报表加载失败，请刷新重试'
        setError(text)
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }, 150)
    return () => { clearTimeout(timer); controller.abort() }
  }, [...deps, revision, refreshKey, visible])
  return { loading, error, reload: () => setRevision(value => value + 1) }
}
