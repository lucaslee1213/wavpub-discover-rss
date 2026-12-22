# 声湃 · 每日发现 RSS 订阅生成器

将 [声湃（wav.pub）每日发现](https://wav.pub/#discover) 的 6 期精选播客（1 期首推 + 5 期推荐）整合为标准 **Podcast RSS 2.0 + iTunes** 订阅源，可直接导入 Apple Podcasts、Pocket Casts、AntennaPod、Overcast、Castro、Follow 等泛用型播客 / RSS 客户端。

## 设计说明

- **数据来源**：抓取公开 SSR 页面 `https://wav.pub/` 的 `__NUXT_DATA__` 结构化数据（`robots.txt` 允许访问），解析失败时降级到页面 JSON-LD；并抓取每期单集页的原始 Shownotes（`notes_html`）、本期亮点（`highlights`）、章节概要（`chapters`）与节目原 RSS 链接，缓存到 `history.json` 中避免重复请求（结果为空时自动回退渲染章节列表）。
- **合规与播放**：**不下载、不缓存、不代理音频**，`<enclosure>` 直接指向声湃官方 `https://tk.wavpub.com/...` 地址，客户端直接回源收听（符合声湃[合作伙伴接入说明](https://wav.pub/about/partner)中对泛用型客户端回源播放的规范），同时保留原文链接、原播客节目链接与外部平台（小宇宙/喜马拉雅等）链接。
- **排序优化**：按发现时间（`site.generated_at`）写入 `<pubDate>`，避免原发布日期较早的推荐单集被客户端压在列表底部；推荐摘要中会保留原发布日期。
- **章节时间戳**：时间轴使用纯文本时间戳（不使用外部 `<a>` 网页链接），让 Apple Podcasts / 小宇宙 / Pocket Casts / Overcast 等客户端自动识别并在当前单集播放器内点击跳转；同时输出 Podlove Simple Chapters（`psc:chapters`）与 Podcasting 2.0 `<podcast:chapters>`（`docs/chapters/*.json`）供支持原生章节的客户端使用。

## 方式一：GitHub Actions + GitHub Pages（推荐，可累积历史）

1. 将本目录推送到你的 GitHub 仓库（公开仓库免费）。
2. 在仓库 **Settings → Pages → Build and deployment** 中，选择 **Deploy from a branch**，分支选 `main`，目录选 `/docs`。
3. 在 **Actions** 页面手动触发一次 `Update WavPub Discover RSS`（之后每天北京时间 `09:30` 与 `21:30` 自动运行）。
4. 获得你的永久 RSS 链接：
   ```text
   https://<你的用户名>.github.io/<仓库名>/feed.xml
   ```
   （会自动在 `docs/history.json` 中累积最多 120 期历史发现单集。）

## 方式二：Cloudflare Worker（部署最快，实时生成）

```bash
npm install -g wrangler
wrangler login
wrangler deploy
```

部署后会得到一个可直接订阅的链接：

```text
https://wavpub-discover-rss.<你的子域名>.workers.dev/feed.xml
```

- 默认带 1 小时边缘缓存（`?refresh=1` 可强制刷新）。
- 若想在 Worker 中也保留历史发现单集，可创建 Cloudflare KV 并取消 `wrangler.toml` 中的 `[[kv_namespaces]]` 注释。

## 方式三：本地生成测试

零第三方依赖（Python 3.9+ 标准库）：

```bash
python generate_feed.py --output feed.xml --history history.json
```
