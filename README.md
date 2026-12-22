# 声湃 · 每日发现 RSS 订阅生成器

将 [声湃（wav.pub）每日发现](https://wav.pub/#discover) 的 6 期精选播客（1 期首推 + 5 期推荐）整合为标准 **Podcast RSS 2.0 + iTunes** 订阅源，可直接导入 Apple Podcasts、Pocket Casts、AntennaPod、Overcast、Castro、Follow 等泛用型播客 / RSS 客户端。

## 设计说明

- **数据来源**：抓取公开 SSR 页面 `https://wav.pub/` 的 `__NUXT_DATA__` 结构化数据（`robots.txt` 允许访问），解析失败时降级到页面 JSON-LD；并逐期读取单集详情页，完整提取**原节目 Shownotes（文字 + 图片 + 原始链接）**与**声湃 AI 推荐/精读字段**（`summary`、`why`、`highlights`、`chapters`、`audience`、`school`、`mentions`、`ads`、`facts`、`dims`），以及逐字稿 VTT 地址，缓存到 `history.json` 避免重复请求。
- **双层内容排版（适配不同客户端标准）**：
  - `<description>` 输出严格白名单 HTML（仅 `<p>`、`<strong>`、`<em>`、`<br/>`、`<ul>`、`<ol>`、`<li>`、`<a>`），移除 `<img>`、`<hr/>`、`<span>`、`<h2>`、`<blockquote>` 与内联 `style`，将 `<img>` 转为可点击链接、`<hr/>` 转为文本分隔线、`<blockquote>` 转为带 `▎ ` 前缀的段落，并拆掉 `<li><p>` 双重行距，确保在 Apple Podcasts、Spotify、Pocket Casts、Overcast、Castro、小宇宙等播客客户端中排版整洁。
  - `<content:encoded>` 输出完整富文本 HTML（保留封面、内嵌图片、`<hr/>`、`<h3>`、`<blockquote>` 及图片链接兜底），供 Folo/Follow、NetNewsWire、Reeder、Inoreader、AntennaPod 等 RSS 阅读器与富文本播客客户端使用。
  - `<itunes:summary>` 与 `<itunes:subtitle>` 输出纯文本（无 HTML 标签，分别限制在 4000 / 120 字符以内），并按声湃详情页顺序组织「创作者写的节目说明」→「声湃 AI 推荐与精读」各栏目。
- **逐字稿（Apple Podcasts / Podcasting 2.0 标准）**：提取声湃官方 WebVTT 逐字稿地址，写入每期 `<podcast:transcript url="...vtt" type="text/vtt" language="zh-CN" rel="captions"/>`（格式与声湃官方 `proxy.wavpub.com` RSS 一致）；同时在章节 JSON 中添加 `endTime`，并补充 `<itunes:type>`、`<itunes:episodeType>`、`<itunes:subtitle>`、`<copyright>` 等标准播客标签。
- **Apple Podcasts 兼容性**：补充 `<itunes:owner>`（含邮箱）、`<link>https://wav.pub/</link>`、`zh-cn` 语言；封面图通过声湃图片处理参数生成 **1400×1400、<512KB 的 JPEG**（仅对原图 ≥1400 的封面写入 `<itunes:image>`）；通过 `HEAD` 获取真实音频字节数并缓存到 `audio_size`，写入标准 `<enclosure length="...">`。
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
