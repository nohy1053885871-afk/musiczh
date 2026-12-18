import { Hono } from 'hono'
import db from '../db.js'
import { parseTimeRange } from '../lib/timeRange.js'

const adminStats = new Hono()
// 概览：人维度 / 件维度 8+ 个核心指标
adminStats.get('/overview', (c) => {
  const { from, to, range } = parseTimeRange(c)

  const cnt = (sql: string, ...params: any[]) =>
    (db.prepare(sql).get(from, to, ...params) as { n: number }).n

  const pv = cnt("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND ts <= ? AND event = 'pageview'")
  const uv = cnt("SELECT COUNT(DISTINCT visitor_id) AS n FROM events WHERE ts >= ? AND ts <= ? AND event = 'pageview'")
  // UV 口径与下方 funnel 一致：上传含被拒（含老 drop/pick + 新 attempt/reject）；下载含失败（含老 click + 新 done/fail）
  const uploadUv = cnt(
    "SELECT COUNT(DISTINCT visitor_id) AS n FROM events WHERE ts >= ? AND ts <= ? AND event IN ('upload_drop','upload_pick','upload_attempt','upload_reject')",
  )
  const downloadUv = cnt(
    "SELECT COUNT(DISTINCT visitor_id) AS n FROM events WHERE ts >= ? AND ts <= ? AND event IN ('row_download_click','btn_download_all_click','btn_download_zip_click','download_done','download_fail')",
  )
  // 「上传文件总数」口径
  // 历史：用 SUM(upload_drop/pick.count)，但 drop/pick 是动作事件，部分路径（剪贴板、API）漏埋导致总数偏低
  // v0.4.1 起改用 file 级事件求和：upload_attempt（进队列）+ upload_reject（被拒），跟卡片 6 段拆解的语义严格自洽
  // upload_attempt + upload_reject 这两个事件 v0.3 起每个文件都发，覆盖 100% 路径
  const uploadFiles = cnt(
    `SELECT COUNT(*) AS n FROM events
       WHERE ts >= ? AND ts <= ? AND event IN ('upload_attempt','upload_reject')`,
  )
  // v0.4.3 临时观察字段：保留 v0.4.0 之前的旧口径，运营后台并列展示做新旧对比
  // 1-2 月若新口径稳定收敛（即新 ≥ 旧 且偏差平稳），移除本字段 + 对应观察卡片
  const uploadFilesLegacy = cnt(
    `SELECT COALESCE(SUM(CAST(json_extract(props,'$.count') AS INTEGER)), 0) AS n
       FROM events WHERE ts >= ? AND ts <= ? AND event IN ('upload_drop','upload_pick')`,
  )
  // 上传校验拒（格式 / 大小 / 队列上限），每个被拒文件一条
  // v0.4.8 起严格被拒：剔除 LARGE_BATCH_DISMISSED（"主动取消"已独立成态，见下方 dismissedFiles）
  const uploadReject = cnt(
    `SELECT COUNT(*) AS n FROM events
       WHERE ts >= ? AND ts <= ? AND event = 'upload_reject'
         AND COALESCE(json_extract(props,'$.reject_reason'),'') != 'LARGE_BATCH_DISMISSED'`,
  )
  // v0.4.8 「主动取消」= 用户在 ≥50 文件警告弹窗里点「重新选择」/ ESC，前端逐文件补发的 upload_reject
  // 与"被拒"分类语义割裂：主动取消是用户行为（反悔不上传），不是上传校验失败
  const dismissedFiles = cnt(
    `SELECT COUNT(*) AS n FROM events
       WHERE ts >= ? AND ts <= ? AND event = 'upload_reject'
         AND json_extract(props,'$.reject_reason') = 'LARGE_BATCH_DISMISSED'`,
  )
  // 「确认上传数」= 上传总数 − 主动取消（剔除用户反悔后的真实上传件数）
  // 漏斗 file 维度第二层 / 首页同名卡片消费
  const confirmedUploadFiles = uploadFiles - dismissedFiles
  const decryptDone = cnt("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND ts <= ? AND event = 'decrypt_done'")
  const decryptFail = cnt("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND ts <= ? AND event = 'decrypt_fail'")
  const transcodeDone = cnt("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND ts <= ? AND event = 'transcode_done'")
  const transcodeFail = cnt("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND ts <= ? AND event = 'transcode_fail'")
  // 「转换成功」= 解密成功（件） + 原始 .flac 直接转码成功（件）
  // 原始 flac 上传时 transcode_done 不带 source；解密产物再转码会带 source=ncm/kgm/vpr
  // 这样同一个文件「先解密再转码」只算一次，避免双计数
  const rawFlacTranscodeDone = cnt(
    `SELECT COUNT(*) AS n FROM events
       WHERE ts >= ? AND ts <= ?
         AND event = 'transcode_done'
         AND json_extract(props,'$.source') IS NULL`,
  )
  // 原 flac 上传转码失败件数（用于「上传文件总数」卡的拆分小字 + tooltip）
  const rawFlacTranscodeFail = cnt(
    `SELECT COUNT(*) AS n FROM events
       WHERE ts >= ? AND ts <= ?
         AND event = 'transcode_fail'
         AND json_extract(props,'$.source') IS NULL`,
  )
  const convertDone = decryptDone + rawFlacTranscodeDone

  // v0.4.1 新增「中止 / 未完成 / 历史」三段，重梳「上传文件总数」卡片拆分小字
  // 中止 = pagehide 时仍在 inflight 的文件（auto-FLAC OOM / 用户关页 / 切后台被杀）
  const decryptAbandon = cnt(
    "SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND ts <= ? AND event = 'decrypt_abandon'",
  )
  const transcodeAbandon = cnt(
    "SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND ts <= ? AND event = 'transcode_abandon'",
  )
  // 未完成 = upload_attempt 有 file_id 但无任何下游事件（含 done / fail / abandon）
  // 这是埋点 SDK 没兜住的边界 case：JS 主线程异常 / 网络丢包 / pagehide 之外的销毁路径
  const pendingFiles = cnt(
    `SELECT COUNT(*) AS n FROM events
       WHERE ts >= ? AND ts <= ?
         AND event = 'upload_attempt'
         AND file_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM events d WHERE d.file_id = events.file_id
             AND d.event IN ('decrypt_done','decrypt_fail','decrypt_abandon',
                             'transcode_done','transcode_fail','transcode_abandon')
         )`,
  )
  // 历史 = v0.4.1 之前的 upload_attempt 事件，无 file_id 无法关联，单独标识
  const legacyFiles = cnt(
    "SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND ts <= ? AND event = 'upload_attempt' AND file_id IS NULL",
  )

  // 6 段拆解口径（按 file_id 关联 upload_attempt 的下游状态，保证加和 = upload_attempt 总数）
  // success/failed/abandoned/pending/legacy 互斥；加 upload_reject 后 = upload_files
  const successFiles = cnt(
    `SELECT COUNT(*) AS n FROM events
       WHERE ts >= ? AND ts <= ?
         AND event = 'upload_attempt' AND file_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM events d WHERE d.file_id = events.file_id
             AND d.event IN ('decrypt_done','transcode_done')
         )`,
  )
  const failedFiles = cnt(
    `SELECT COUNT(*) AS n FROM events
       WHERE ts >= ? AND ts <= ?
         AND event = 'upload_attempt' AND file_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM events d WHERE d.file_id = events.file_id
             AND d.event IN ('decrypt_fail','transcode_fail')
         )
         AND NOT EXISTS (
           SELECT 1 FROM events d WHERE d.file_id = events.file_id
             AND d.event IN ('decrypt_done','transcode_done')
         )`,
  )
  const abandonedFiles = cnt(
    `SELECT COUNT(*) AS n FROM events
       WHERE ts >= ? AND ts <= ?
         AND event = 'upload_attempt' AND file_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM events d WHERE d.file_id = events.file_id
             AND d.event IN ('decrypt_abandon','transcode_abandon')
         )
         AND NOT EXISTS (
           SELECT 1 FROM events d WHERE d.file_id = events.file_id
             AND d.event IN ('decrypt_done','decrypt_fail','transcode_done','transcode_fail')
         )`,
  )

  return c.json({
    range,
    from,
    to,
    pv,
    uv,
    upload_uv: uploadUv,
    download_uv: downloadUv,
    upload_files: uploadFiles,
    // v0.4.8 新增
    dismissed_files: dismissedFiles,
    confirmed_upload_files: confirmedUploadFiles,
    upload_files_legacy: uploadFilesLegacy,
    decrypt_done: decryptDone,
    decrypt_fail: decryptFail,
    decrypt_success_rate:
      decryptDone + decryptFail > 0 ? decryptDone / (decryptDone + decryptFail) : null,
    transcode_done: transcodeDone,
    transcode_fail: transcodeFail,
    transcode_success_rate:
      transcodeDone + transcodeFail > 0 ? transcodeDone / (transcodeDone + transcodeFail) : null,
    convert_done: convertDone,
    raw_flac_transcode_done: rawFlacTranscodeDone,
    raw_flac_transcode_fail: rawFlacTranscodeFail,
    upload_reject: uploadReject,
    // v0.4.1 新增字段（admin Overview 卡片拆分小字消费）
    decrypt_abandon: decryptAbandon,
    transcode_abandon: transcodeAbandon,
    abandon_total: decryptAbandon + transcodeAbandon,
    pending_files: pendingFiles,
    legacy_files: legacyFiles,
    // 6 段拆解口径：按 file_id 关联，加和 = upload_attempt 总数；再加 upload_reject = upload_files
    success_files: successFiles,
    failed_files: failedFiles,
    abandoned_files: abandonedFiles,
  })
})

// 漏斗：人维度 4 层（访问→上传→转换→下载） / 件维度 3 层（上传→转换→下载）
// 「上传」层含被拒文件（漏斗的诊断价值就在于看每个环节流失多少）
// 「转换成功」= decrypt_done + 原始 flac 上传 transcode_done（source 为空），避免双计数
// 兼容历史数据：旧事件 upload_drop/upload_pick + *_download_click 也计入对应层
adminStats.get('/funnel', (c) => {
  const { from, to, range } = parseTimeRange(c)
  const cnt = (sql: string) => (db.prepare(sql).get(from, to) as { n: number }).n

  // 人维度（UV）
  const userVisit = cnt(
    "SELECT COUNT(DISTINCT visitor_id) AS n FROM events WHERE ts >= ? AND ts <= ? AND event = 'pageview'",
  )
  const userUpload = cnt(
    "SELECT COUNT(DISTINCT visitor_id) AS n FROM events WHERE ts >= ? AND ts <= ? AND event IN ('upload_attempt','upload_reject','upload_drop','upload_pick')",
  )
  // 「转换成功」层口径 = decrypt_done + 原始 flac 上传转码成功（transcode_done 且 source 为空）
  // 同一个文件先解密再转码不会被双计数：解密产物的 transcode_done 带 source=ncm/kgm/vpr，会被排除
  const userDecrypt = cnt(
    `SELECT COUNT(DISTINCT visitor_id) AS n FROM events
       WHERE ts >= ? AND ts <= ?
         AND ( event = 'decrypt_done'
            OR (event = 'transcode_done' AND json_extract(props,'$.source') IS NULL) )`,
  )
  const userDownload = cnt(
    "SELECT COUNT(DISTINCT visitor_id) AS n FROM events WHERE ts >= ? AND ts <= ? AND event IN ('download_done','download_fail','row_download_click','btn_download_all_click','btn_download_zip_click')",
  )

  // 件维度（文件数）
  // 上传层口径与 overview 卡片「上传文件总数」严格一致：upload_attempt + upload_reject
  // v0.4.1 起放弃 SUM(upload_drop/pick.count)——drop/pick 是动作事件，部分路径漏埋导致总数偏低
  const fileUpload = cnt(
    `SELECT COUNT(*) AS n FROM events
       WHERE ts >= ? AND ts <= ? AND event IN ('upload_attempt','upload_reject')`,
  )
  // v0.4.8 「主动取消」件数：用户在 ≥50 文件警告弹窗里反悔的文件
  const fileDismissed = cnt(
    `SELECT COUNT(*) AS n FROM events
       WHERE ts >= ? AND ts <= ? AND event = 'upload_reject'
         AND json_extract(props,'$.reject_reason') = 'LARGE_BATCH_DISMISSED'`,
  )
  // v0.4.8 「确认上传」= 上传总数 − 主动取消，作为 file 漏斗第二层
  const fileConfirmed = fileUpload - fileDismissed
  const fileDecrypt = cnt(
    `SELECT COUNT(*) AS n FROM events
       WHERE ts >= ? AND ts <= ?
         AND ( event = 'decrypt_done'
            OR (event = 'transcode_done' AND json_extract(props,'$.source') IS NULL) )`,
  )
  const fileDownload = cnt(
    "SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND ts <= ? AND event = 'download_done'",
  )

  const buildSteps = (raw: { name: string; n: number }[]) => {
    const first = raw[0]?.n ?? 0
    return raw.map((r, i) => {
      const prev = i === 0 ? r.n : raw[i - 1].n
      return {
        name: r.name,
        n: r.n,
        // 兼容老前端字段（dim=user 时仍是 UV，dim=file 时是文件数）
        uv: r.n,
        pct_of_prev: prev > 0 ? r.n / prev : null,
        pct_of_first: first > 0 ? r.n / first : null,
      }
    })
  }

  return c.json({
    range,
    from,
    to,
    user: {
      steps: buildSteps([
        { name: '访问', n: userVisit },
        { name: '上传', n: userUpload },
        { name: '转换成功', n: userDecrypt },
        { name: '下载', n: userDownload },
      ]),
    },
    file: {
      // v0.4.8 加层「确认上传」：剔除主动取消后用户真正确认要处理的件数
      // 上传总数 → 确认上传 → 转换成功 → 下载（user 维度漏斗本期不动）
      steps: buildSteps([
        { name: '上传总数', n: fileUpload },
        { name: '确认上传', n: fileConfirmed },
        { name: '转换成功', n: fileDecrypt },
        { name: '下载',     n: fileDownload },
      ]),
    },
  })
})

// 按钮 曝光 / 点击 PV / UV
// 「行动后缀」= _click / _confirm / _close / _dismiss（弹窗的 confirm/close/dismiss 与按钮 click 同视为「点击行为」）
// 「曝光后缀」= _view

export default adminStats
