// 供按报表回滚与同快照对账使用。默认读取已就绪分区。
export function useRawRows(report: string) {
  if (process.env.REPORT_READ_MODE === 'raw') return true
  return (process.env.REPORT_RAW_REPORTS ?? '').split(',').some(key => key.trim() === report)
}
