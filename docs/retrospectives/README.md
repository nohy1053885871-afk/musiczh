# 拾音迭代复盘日志

> 每次大版本收官时新增一节。**下次开始迭代前**，先扫一遍**最新一节的 action items**，看上次哪些做完了、哪些拖了——做完的在新节里复盘效果，拖了的搬进新节继续 owner。
>
> 文件结构每节固定三块：①「数据快照」②「上次 action 回顾」（#1 没有上一次，从 #2 开始）③「本次新增 action items」+ 下次要看的指标。

> 自 2026-06-09 起，每篇复盘**单独成文**放在本文件夹，命名 `NN-版本-日期.md`（NN 与正文里的「复盘 #N」对应）。下次开始迭代前先读**最新一篇**的 action items。

## 索引（倒序，最新在上）

| # | 主题 | 日期 | 文件 |
|---|---|---|---|
| #28 | 后台 v0.4.27 / API v0.4.20 全页面查询优化 | 2026-12-20 | [28-admin-v0.4.27-full-page-performance-20261220.md](28-admin-v0.4.27-full-page-performance-20261220.md) |
| #27 | 后台 v0.4.26 / API v0.4.19 查询与汇总 | 2026-12-19 | [27-admin-v0.4.26-analytics-performance-20261219.md](27-admin-v0.4.26-analytics-performance-20261219.md) |
| #26 | v0.8.19 打赏二维码预加载 | 2026-12-04 | [26-v0.8.19-footer-qr-preload-20261204.md](26-v0.8.19-footer-qr-preload-20261204.md) |
| #25 | v0.8.18 ZIP 内存错误提示与分批下载引导 | 2026-10-17 | [25-v0.8.18-zip-memory-guidance-20261017.md](25-v0.8.18-zip-memory-guidance-20261017.md) |
| #24 | v0.8.17 空态页脚吸底与备案样式 | 2026-10-14 | [24-v0.8.17-sticky-footer-layout-20261014.md](24-v0.8.17-sticky-footer-layout-20261014.md) |
| #23 | v0.8.16 双域备案页脚 | 2026-10-13 | [23-v0.8.16-icp-filing-footer-20261013.md](23-v0.8.16-icp-filing-footer-20261013.md) |
| #22 | v0.8.15 页脚悬浮热区收缩 | 2026-10-02 | [22-v0.8.15-footer-hover-hitbox-20261002.md](22-v0.8.15-footer-hover-hitbox-20261002.md) |
| #21 | v0.8.14 页脚打赏浮层与运营闭环 | 2026-10-02 | [21-v0.8.14-footer-hover-card-20261002.md](21-v0.8.14-footer-hover-card-20261002.md) |
| #20 | v0.8.13 CBR 转码时长修复 | 2026-10-01 | [20-v0.8.13-cbr-duration-20261001.md](20-v0.8.13-cbr-duration-20261001.md) |
| #19 | v0.8.12 旧域临时跳转开关 | 2026-09-17 | [19-v0.8.12-legacy-domain-redirect-20260917.md](19-v0.8.12-legacy-domain-redirect-20260917.md) |
| #18 | v0.8.11 QQ 旧版客户端外部链接阶段一 | 2026-08-31 | [18-v0.8.11-qq-installer-external-link-20260831.md](18-v0.8.11-qq-installer-external-link-20260831.md) |
| #17 | v0.8.10 首页双域名公告与生产密钥轮换 | 2026-08-29 | [17-v0.8.10-homepage-announcements-20260829.md](17-v0.8.10-homepage-announcements-20260829.md) |
| #16 | v0.8.9 受限页辅助文案与独立曝光埋点 | 2026-08-29 | [16-v0.8.9-restricted-page-assist-20260829.md](16-v0.8.9-restricted-page-assist-20260829.md) |
| #15 | Cloudflare API、运营后台与阿里云 Tunnel 上线 | 2026-08-28 | [15-cloudflare-api-admin-tunnel-20260828.md](15-cloudflare-api-admin-tunnel-20260828.md) |
| #14 | Cloudflare 正式域名与双构建上线 | 2026-08-27 | [14-cloudflare-formal-launch-20260827.md](14-cloudflare-formal-launch-20260827.md) |
| #13 | v0.8.6 IP 访问控制与 SEO 宣传清理（本地验收） | 2026-08-26 | [13-v0.8.6-site-access-seo-cleanup-20260826.md](13-v0.8.6-site-access-seo-cleanup-20260826.md) |
| #12 | v0.8.5 首页指引运营开关（本地验收） | 2026-08-23 | [12-v0.8.5-homepage-guidance-flag-20260823.md](12-v0.8.5-homepage-guidance-flag-20260823.md) |
| #11 | v0.8.4 酷狗外部 Key 失败引导 | 2026-08-11 | [11-v0.8.4-kugou-guidance-20260811.md](11-v0.8.4-kugou-guidance-20260811.md) |
| #10 | v0.8.3 下载引导优化 | 2026-08-10 | [10-v0.8.3-download-guidance-20260809.md](10-v0.8.3-download-guidance-20260809.md) |
| #9 | v0.8.2 低版本浏览器弱提示 | 2026-08-06 | [09-v0.8.2-browser-compat-20260806.md](09-v0.8.2-browser-compat-20260806.md) |
| #8 | v0.8.1 全格式封面可靠性修复（本地验收） | 2026-07-31 | [08-v0.8.1-cover-reliability-20260731.md](08-v0.8.1-cover-reliability-20260731.md) |
| #7 | v0.8.0 喜马拉雅 XM 与 M4A 转码 | 2026-07-28 | [07-v0.8.0-xm-20260728.md](07-v0.8.0-xm-20260728.md) |
| #6 | 运营后台 v0.4.13 首页查询性能重构 | 2026-07-21 | [06-admin-v0.4.13-20260721.md](06-admin-v0.4.13-20260721.md) |
| #5 | v0.6.4 上线后近 7 天数据复盘 | 2026-06-09 | [05-v0.6.4-20260609.md](05-v0.6.4-20260609.md) |
| #4 | 运营后台 v0.4.8「主动取消」独立成态 | 2026-05-29 | [04-admin-v0.4.8-20260529.md](04-admin-v0.4.8-20260529.md) |
| #3 | v0.6.3 封面与标签补齐 | 2026-05-28 | [03-v0.6.3-20260528.md](03-v0.6.3-20260528.md) |
| #2 | v0.5 → v0.6 收官 | 2026-05-26 | [02-v0.5-v0.6-20260526.md](02-v0.5-v0.6-20260526.md) |
| #1 | v0.1 → v0.4 收官 | 2026-05-11 | [01-v0.1-v0.4-20260511.md](01-v0.1-v0.4-20260511.md) |

> 新增复盘：在本文件夹新建 `NN-版本-日期.md`，并在上表顶部追加一行。纯数据复盘范式参考 #5。
