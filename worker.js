/**
 * Cloudflare Worker: live RSS 2.0 + iTunes feed for https://wav.pub/#discover
 *
 * - Fetches only the public SSR HTML of https://wav.pub/ (cached at the edge for 1 hour).
 * - Never proxies or caches audio; enclosures link straight to official tk.wavpub.com URLs.
 * - Optional KV binding `HISTORY_KV` keeps daily discoveries across updates (key: "episodes").
 */

const SITE_URL = "https://wav.pub/";
const CACHE_TTL_SECONDS = 3600;
const MAX_ITEMS = 120;
const SPECIAL_WRAPPERS = new Set(["Reactive", "ShallowReactive", "Ref", "ShallowRef", "Set", "Date", "URL"]);

export default {
  async fetch(request, env, ctx) {
    const reqUrl = new URL(request.url);
    if (reqUrl.pathname === "/favicon.ico") {
      return new Response(null, { status: 204 });
    }
    const chaptersMatch = reqUrl.pathname.match(/^\/chapters\/([A-Za-z0-9._-]+)\.json$/);
    if (chaptersMatch) {
      const cache = caches.default;
      const epCache = await cache.match(new Request(reqUrl.origin + "/__episodes.json", { method: "GET" }));
      const list = epCache ? await epCache.json() : [];
      const target = list.find((ep) => episodeSlug(ep) === chaptersMatch[1]);
      if (!target || !Array.isArray(target.chapters) || !target.chapters.length) {
        return new Response("Not Found", { status: 404 });
      }
      const chapters = target.chapters
        .filter((c) => c && c.title)
        .map((c) => {
          const item = { startTime: chapterStartSec(c), title: c.title };
          if (target.cover) item.img = target.cover;
          if (c.summary) item.summary = c.summary;
          return item;
        });
      return new Response(JSON.stringify({ version: "1.2.0", chapters }), {
        status: 200,
        headers: {
          "Content-Type": "application/json+chapters; charset=utf-8",
          "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}`,
        },
      });
    }
    if (reqUrl.pathname !== "/" && reqUrl.pathname !== "/feed.xml" && reqUrl.pathname !== "/rss.xml") {
      return new Response("Not Found. Use /feed.xml", { status: 404 });
    }

    const cache = caches.default;
    const cacheKey = new Request(reqUrl.origin + "/feed.xml", { method: "GET" });
    const cached = await cache.match(cacheKey);
    if (cached && reqUrl.searchParams.get("refresh") !== "1") {
      return cached;
    }

    const resp = await fetch(SITE_URL, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; WavPubDiscoverRSS/1.0; +https://wav.pub/)",
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "zh-CN,zh;q=0.9",
      },
    });
    if (!resp.ok) {
      return new Response(`Upstream error: ${resp.status}`, { status: 502 });
    }

    const pageHtml = await resp.text();
    const { meta, episodes: freshEpisodes } = extractDiscover(pageHtml);
    if (!freshEpisodes.length) {
      return new Response("No discover episodes parsed from wav.pub", { status: 502 });
    }

    let episodes = freshEpisodes;
    if (env && env.HISTORY_KV) {
      try {
        const stored = await env.HISTORY_KV.get("episodes", { type: "json" });
        const history = Array.isArray(stored) ? stored : [];
        episodes = mergeEpisodes(freshEpisodes, history, MAX_ITEMS);
      } catch (_err) {
        episodes = freshEpisodes;
      }
    }

    // Fetch original show notes for episodes not yet cached (up to 8 per run)
    const enrichedCount = await enrichWithShownotes(episodes, 8);
    if (env && env.HISTORY_KV && enrichedCount > 0) {
      ctx.waitUntil(env.HISTORY_KV.put("episodes", JSON.stringify(episodes)));
    }

    const selfUrl = reqUrl.origin + "/feed.xml";
    const chaptersBase = reqUrl.origin + "/chapters/";
    const xml = renderRss(meta, episodes, selfUrl, chaptersBase);
    const out = new Response(xml, {
      status: 200,
      headers: {
        "Content-Type": "application/rss+xml; charset=utf-8",
        "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}`,
      },
    });
    ctx.waitUntil(cache.put(cacheKey, out.clone()));
    ctx.waitUntil(
      cache.put(
        new Request(reqUrl.origin + "/__episodes.json", { method: "GET" }),
        new Response(JSON.stringify(episodes), {
          headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}` },
        })
      )
    );
    return out;
  },
};

function decodeNuxtArray(arr) {
  function resolve(val, seen = new Set()) {
    if (typeof val === "number" && Number.isInteger(val) && val >= 0 && val < arr.length) {
      if (seen.has(val)) return null;
      const target = arr[val];
      if (target && typeof target === "object") {
        const nextSeen = new Set(seen);
        nextSeen.add(val);
        return resolve(target, nextSeen);
      }
      return target;
    }
    if (Array.isArray(val)) {
      if (val.length === 2 && typeof val[0] === "string" && SPECIAL_WRAPPERS.has(val[0])) {
        return resolve(val[1], seen);
      }
      return val.map((x) => resolve(x, seen));
    }
    if (val && typeof val === "object") {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = resolve(v, seen);
      }
      return out;
    }
    return val;
  }

  return { resolve };
}

function extractHomeFromNuxt(arr) {
  const { resolve } = decodeNuxtArray(arr);
  for (const item of arr) {
    if (item && typeof item === "object" && !Array.isArray(item) && "hero" in item && "discover" in item) {
      return resolve(item, new Set());
    }
  }
  return null;
}

function absUrl(val, base = SITE_URL) {
  if (!val) return "";
  try {
    return new URL(val, base).toString();
  } catch {
    return "";
  }
}

function inferMimeType(audioUrl) {
  const lower = audioUrl.split("?")[0].toLowerCase();
  if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) return "audio/mp4";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".aac")) return "audio/aac";
  if (lower.endsWith(".ogg") || lower.endsWith(".opus")) return "audio/ogg";
  if (lower.endsWith(".wav")) return "audio/wav";
  return "audio/mp4";
}

function normalizeEpisode(raw, baseTimeMs, position) {
  if (!raw || typeof raw !== "object") return null;
  const title = String(raw.title || "").trim();
  const url = absUrl(raw.url);
  if (!title || !url) return null;

  const podcast = raw.podcast && typeof raw.podcast === "object" ? raw.podcast : {};
  const player = raw.player && typeof raw.player === "object" ? raw.player : {};
  const cat = raw.cat && typeof raw.cat === "object" ? raw.cat : {};
  const platform = raw.platform && typeof raw.platform === "object" ? raw.platform : {};
  const audioUrl = String(player.src || "").trim();
  const durationSec = Number(player.duration_sec || raw.duration_sec || 0) || 0;
  const facts = Array.isArray(raw.facts)
    ? raw.facts
        .filter((f) => f && typeof f === "object")
        .map((f) => `${f.pre || ""}${f.b || ""}${f.post || ""}`.trim())
        .filter(Boolean)
    : [];
  const dims = Array.isArray(raw.dims) ? raw.dims.map((d) => String(d).trim()).filter(Boolean) : [];

  return {
    id: String(raw.id || raw.download_id || url),
    title,
    podcast_title: String(podcast.title || "").trim(),
    podcast_url: absUrl(podcast.url),
    url,
    audio_url: audioUrl,
    audio_type: audioUrl ? inferMimeType(audioUrl) : "",
    duration_sec: Math.round(durationSec),
    pub_date_orig: String(raw.pub_date || "").trim(),
    dur_text: String(raw.dur_text || "").trim(),
    cover: absUrl(raw.cover),
    why: String(raw.why || "").trim(),
    category: String(cat.name || "").trim(),
    dims,
    facts,
    platform_label: String(platform.label || "").trim(),
    platform_url: absUrl(platform.url),
    is_hero: position === 0,
    discovered_at: new Date(baseTimeMs - position * 60000).toISOString(),
  };
}

function extractDiscover(pageHtml) {
  const m = pageHtml.match(/<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (m) {
    try {
      const arr = JSON.parse(m[1]);
      if (Array.isArray(arr)) {
        const home = extractHomeFromNuxt(arr);
        if (home && typeof home === "object") {
          const site = home.site && typeof home.site === "object" ? home.site : {};
          const parsedTime = Date.parse(site.generated_at || "");
          const baseMs = Number.isFinite(parsedTime) ? parsedTime : Date.now();
          const rawEps = [];
          if (home.hero && typeof home.hero === "object") rawEps.push(home.hero);
          if (Array.isArray(home.discover)) rawEps.push(...home.discover.filter((x) => x && typeof x === "object"));
          const seen = new Set();
          const episodes = [];
          rawEps.forEach((raw, idx) => {
            const ep = normalizeEpisode(raw, baseMs, idx);
            if (ep && !seen.has(ep.id)) {
              seen.add(ep.id);
              episodes.push(ep);
            }
          });
          if (episodes.length) {
            return { meta: { generated_at: new Date(baseMs).toISOString() }, episodes };
          }
        }
      }
    } catch (_err) {
      // fall through to JSON-LD
    }
  }
  return extractJsonLdFallback(pageHtml);
}

function extractJsonLdFallback(pageHtml) {
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  const now = Date.now();
  let match;
  while ((match = re.exec(pageHtml)) !== null) {
    try {
      const data = JSON.parse(match[1]);
      const graph = Array.isArray(data["@graph"]) ? data["@graph"] : [data];
      for (const node of graph) {
        if (node && node["@type"] === "ItemList" && node.name === "今日发现" && Array.isArray(node.itemListElement)) {
          const episodes = node.itemListElement
            .map((entry, idx) => {
              const ep = entry && entry.item;
              if (!ep) return null;
              const url = absUrl(ep.url);
              const series = ep.partOfSeries || {};
              return {
                id: url,
                title: String(ep.name || "").trim(),
                podcast_title: String(series.name || "").trim(),
                podcast_url: absUrl(series.url),
                url,
                audio_url: "",
                audio_type: "",
                duration_sec: 0,
                pub_date_orig: String(ep.datePublished || "").trim(),
                dur_text: "",
                cover: "",
                why: "",
                category: "",
                dims: [],
                facts: [],
                platform_label: "",
                platform_url: "",
                is_hero: idx === 0,
                discovered_at: new Date(now - idx * 60000).toISOString(),
              };
            })
            .filter(Boolean);
          if (episodes.length) return { meta: { generated_at: new Date(now).toISOString() }, episodes };
        }
      }
    } catch (_err) {
      // continue
    }
  }
  return { meta: { generated_at: new Date(now).toISOString() }, episodes: [] };
}

function mergeEpisodes(fresh, history, maxItems) {
  const byId = new Map();
  for (const item of history) {
    if (item && item.id) byId.set(String(item.id), item);
  }
  for (const item of fresh) {
    const prev = byId.get(String(item.id));
    if (prev) {
      const merged = { ...item };
      if (prev.discovered_at) merged.discovered_at = prev.discovered_at;
      for (const k of ["shownotes_html", "highlights", "chapters", "show_rss", "shownotes_fetched"]) {
        if (k in prev) merged[k] = prev[k];
      }
      byId.set(String(item.id), merged);
    } else {
      byId.set(String(item.id), item);
    }
  }
  return [...byId.values()]
    .sort((a, b) => (Date.parse(b.discovered_at || b.pub_date_orig) || 0) - (Date.parse(a.discovered_at || a.pub_date_orig) || 0))
    .slice(0, maxItems);
}

function cleanNotesHtml(rawHtml) {
  if (!rawHtml) return "";
  let cleaned = String(rawHtml);
  cleaned = cleaned.replace(/<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  cleaned = cleaned.replace(/<button\b[^>]*>([\s\S]*?)<\/button>/gi, (_m, inner) => inner.trim() || "");
  cleaned = cleaned.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  cleaned = cleaned.replace(/(href|src)=(["'])(\/[^"']*)\2/gi, (_m, attr, q, p) => `${attr}=${q}${absUrl(p)}${q}`);
  return cleaned.trim();
}

function extractEpisodeDetails(pageHtml) {
  const m = pageHtml.match(/<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  try {
    const arr = JSON.parse(m[1]);
    if (!Array.isArray(arr)) return null;
    const { resolve } = decodeNuxtArray(arr);
    let node = null;
    for (const item of arr) {
      if (item && typeof item === "object" && !Array.isArray(item) && "notes_html" in item && "episode" in item) {
        node = resolve(item, new Set());
        break;
      }
    }
    if (!node || typeof node !== "object") return null;
    const highlights = Array.isArray(node.highlights)
      ? node.highlights
          .filter((h) => h && h.text)
          .map((h) => ({ label: String(h.label || "").trim(), text: String(h.text || "").trim() }))
      : [];
    const chapters = Array.isArray(node.chapters)
      ? node.chapters
          .filter((c) => c && c.title)
          .map((c) => ({
            at: String(c.at_text || "").trim(),
            at_sec: Number.isFinite(c.at) ? Math.floor(Number(c.at)) : 0,
            title: String(c.title || "").trim(),
            summary: String(c.summary || "").trim(),
          }))
      : [];
    const podcastInfo = node.podcast && typeof node.podcast === "object" ? node.podcast : {};
    const whereInfo = node.where && typeof node.where === "object" ? node.where : {};
    return {
      shownotes_html: cleanNotesHtml(node.notes_html || ""),
      highlights,
      chapters,
      show_rss: String(podcastInfo.rss || whereInfo.rss || "").trim(),
      shownotes_fetched: true,
    };
  } catch (_err) {
    return null;
  }
}

async function enrichWithShownotes(episodes, limit = 8) {
  let fetched = 0;
  for (const ep of episodes) {
    if (ep.shownotes_fetched) continue;
    if (!ep.url || !ep.url.startsWith("http")) continue;
    if (fetched >= limit) break;
    try {
      const r = await fetch(ep.url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; WavPubDiscoverRSS/1.0; +https://wav.pub/)",
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "zh-CN,zh;q=0.9",
        },
      });
      if (!r.ok) continue;
      const details = extractEpisodeDetails(await r.text());
      if (details) {
        Object.assign(ep, details);
        fetched += 1;
      }
    } catch (_err) {
      // skip failed episode page
    }
  }
  return fetched;
}

function escXml(str) {
  return String(str || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function cdata(str) {
  return `<![CDATA[${String(str || "").replaceAll("]]>", "]]]]><![CDATA[>")}]]>`;
}

function formatDuration(sec) {
  if (!sec || sec <= 0) return "";
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function chapterStartSec(ch) {
  if (ch && ch.at_sec !== undefined && Number.isFinite(Number(ch.at_sec))) {
    return Math.max(0, Math.floor(Number(ch.at_sec)));
  }
  const atText = String((ch && ch.at) || "").trim();
  if (!atText) return 0;
  const parts = atText.split(":").map((x) => Number.parseFloat(x));
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return Math.max(0, Math.floor(parts[0] * 3600 + parts[1] * 60 + parts[2]));
  if (parts.length === 2) return Math.max(0, Math.floor(parts[0] * 60 + parts[1]));
  if (parts.length === 1) return Math.max(0, Math.floor(parts[0]));
  return 0;
}

function episodeSlug(ep) {
  try {
    const path = new URL(ep.url).pathname.replace(/\/+$/, "");
    const base = path.split("/").pop() || "";
    return base.replace(/[^A-Za-z0-9._-]+/g, "_") || String(ep.id || "episode").replace(/[^A-Za-z0-9._-]+/g, "_");
  } catch (_err) {
    return String(ep.id || "episode").replace(/[^A-Za-z0-9._-]+/g, "_");
  }
}

function buildItemHtml(ep) {
  const parts = [];
  if (ep.cover) {
    parts.push(`<p><img src="${escXml(ep.cover)}" alt="" style="max-width:320px;border-radius:8px;" /></p>`);
  }
  const bits = [];
  if (ep.is_hero) bits.push("<strong>今日首推</strong>");
  if (ep.podcast_title) {
    bits.push(ep.podcast_url ? `<a href="${escXml(ep.podcast_url)}">${escXml(ep.podcast_title)}</a>` : escXml(ep.podcast_title));
  }
  if (ep.pub_date_orig) bits.push(`原发布于 ${escXml(ep.pub_date_orig)}`);
  if (ep.dur_text) bits.push(escXml(ep.dur_text));
  if (ep.category) bits.push(`分类：${escXml(ep.category)}`);
  if (bits.length) parts.push(`<p>${bits.join(" · ")}</p>`);
  if (ep.why) parts.push(`<p>${escXml(ep.why)}</p>`);
  if (ep.dims && ep.dims.length) parts.push(`<p><strong>入选亮点：</strong>${escXml(ep.dims.join(" / "))}</p>`);
  if (ep.facts && ep.facts.length) {
    parts.push(`<ul>${ep.facts.map((f) => `<li>${escXml(f)}</li>`).join("")}</ul>`);
  }
  if (ep.highlights && ep.highlights.length) {
    const hItems = ep.highlights
      .filter((h) => h && h.text)
      .map((h) => `<li><strong>${escXml(h.label || "亮点")}：</strong>${escXml(h.text)}</li>`);
    if (hItems.length) parts.push(`<h3>本期亮点</h3><ul>${hItems.join("")}</ul>`);
  }
  if (ep.shownotes_html) {
    parts.push(`<hr/><h3>原节目 Shownotes</h3>`);
    parts.push(ep.shownotes_html);
  } else if (ep.chapters && ep.chapters.length) {
    const chItems = ep.chapters
      .filter((c) => c && c.title)
      .map((c) => {
        const at = c.at ? `${escXml(c.at)} ` : "";
        const sum = c.summary ? ` — ${escXml(c.summary)}` : "";
        return `<li>${at}${escXml(c.title)}${sum}</li>`;
      });
    if (chItems.length) parts.push(`<hr/><h3>章节概要</h3><ul>${chItems.join("")}</ul>`);
  }
  // Plain-text chapter timestamps (no external <a> links) so podcast clients auto-link and seek in-app.
  if (ep.chapters && ep.chapters.length) {
    const chLines = ep.chapters
      .filter((c) => c && c.title)
      .map((c) => {
        const at = c.at ? `${escXml(c.at)} ` : "";
        const sum = c.summary ? ` — ${escXml(c.summary)}` : "";
        return `<li>${at}${escXml(c.title)}${sum}</li>`;
      });
    parts.push(`<hr/><h3>章节时间线</h3><ul>${chLines.join("")}</ul>`);
  }
  const links = [`<a href="${escXml(ep.url)}">在声湃查看详情与文字精读</a>`];
  if (ep.platform_url && ep.platform_label) {
    links.push(`<a href="${escXml(ep.platform_url)}">前往${escXml(ep.platform_label)}收听</a>`);
  }
  if (ep.show_rss) {
    links.push(`<a href="${escXml(ep.show_rss)}">原节目 RSS</a>`);
  }
  parts.push(`<hr/><p>${links.join(" | ")}</p>`);
  return parts.join("\n");
}

function renderRss(meta, episodes, feedUrl, chaptersBase = "") {
  const title = "声湃 · 每日发现";
  const link = "https://wav.pub/#discover";
  const desc = "聚合声湃（wav.pub）每日发现的值得听的中文播客单集。音频直连官方地址播放，详情与更多节目请访问声湃官网。";
  const lastBuild = new Date(Date.parse(meta.generated_at) || Date.now()).toUTCString();
  const cover = (episodes.find((e) => e.cover) || {}).cover || "";

  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0"',
    '  xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"',
    '  xmlns:atom="http://www.w3.org/2005/Atom"',
    '  xmlns:content="http://purl.org/rss/1.0/modules/content/",',
    '  xmlns:psc="http://podlove.org/simple-chapters"',
    '  xmlns:podcast="https://podcastindex.org/namespace/1.0">',
    "  <channel>",
    `    <title>${escXml(title)}</title>`,
    `    <link>${escXml(link)}</link>`,
    `    <description>${escXml(desc)}</description>`,
    "    <language>zh-CN</language>",
    `    <lastBuildDate>${escXml(lastBuild)}</lastBuildDate>`,
    "    <generator>wavpub-discover-rss-worker</generator>",
    "    <itunes:author>声湃 WavPub (非官方聚合)</itunes:author>",
    `    <itunes:summary>${escXml(desc)}</itunes:summary>`,
    "    <itunes:explicit>false</itunes:explicit>",
    '    <itunes:category text="Technology"/>',
    `    <atom:link href="${escXml(feedUrl)}" rel="self" type="application/rss+xml"/>`,
  ];
  if (cover) {
    out.push(`    <itunes:image href="${escXml(cover)}"/>`);
    out.push("    <image>");
    out.push(`      <url>${escXml(cover)}</url>`);
    out.push(`      <title>${escXml(title)}</title>`);
    out.push(`      <link>${escXml(link)}</link>`);
    out.push("    </image>");
  }

  for (const ep of episodes) {
    const itemTitle = ep.podcast_title ? `${ep.title} — ${ep.podcast_title}` : ep.title;
    const pubDate = new Date(Date.parse(ep.discovered_at || ep.pub_date_orig) || Date.now()).toUTCString();
    const html = buildItemHtml(ep);
    const summary = [ep.podcast_title ? `【${ep.podcast_title}】` : "", ep.why || ""].filter(Boolean).join(" ");
    const dur = formatDuration(ep.duration_sec);

    out.push("    <item>");
    out.push(`      <title>${escXml(itemTitle)}</title>`);
    out.push(`      <link>${escXml(ep.url)}</link>`);
    out.push(`      <guid isPermaLink="true">${escXml(ep.url)}</guid>`);
    out.push(`      <pubDate>${escXml(pubDate)}</pubDate>`);
    out.push(`      <description>${cdata(html)}</description>`);
    out.push(`      <content:encoded>${cdata(html)}</content:encoded>`);
    if (ep.podcast_title) out.push(`      <itunes:author>${escXml(ep.podcast_title)}</itunes:author>`);
    if (summary) out.push(`      <itunes:summary>${escXml(summary)}</itunes:summary>`);
    if (ep.category) out.push(`      <category>${escXml(ep.category)}</category>`);
    if (ep.cover) out.push(`      <itunes:image href="${escXml(ep.cover)}"/>`);
    if (dur) out.push(`      <itunes:duration>${escXml(dur)}</itunes:duration>`);
    if (ep.chapters && ep.chapters.length) {
      out.push('      <psc:chapters xmlns:psc="http://podlove.org/simple-chapters" version="1.2">');
      for (const c of ep.chapters) {
        if (!c || !c.title) continue;
        const start = chapterStartSec(c);
        const h = Math.floor(start / 3600);
        const mi = Math.floor((start % 3600) / 60);
        const s = start % 60;
        const pad = (n) => String(n).padStart(2, "0");
        const startStr = `${pad(h)}:${pad(mi)}:${pad(s)}.000`;
        out.push(`        <psc:chapter start="${startStr}" title="${escXml(c.title)}" />`);
      }
      out.push("      </psc:chapters>");
      if (chaptersBase) {
        const chUrl = `${chaptersBase}${episodeSlug(ep)}.json`;
        out.push(`      <podcast:chapters url="${escXml(chUrl)}" type="application/json+chapters"/>`);
      }
    }
    if (ep.audio_url) {
      out.push(`      <enclosure url="${escXml(ep.audio_url)}" length="0" type="${escXml(ep.audio_type || "audio/mp4")}"/>`);
    }
    out.push("    </item>");
  }

  out.push("  </channel>", "</rss>", "");
  return out.join("\n");
}
