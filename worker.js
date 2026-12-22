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
const DETAILS_VERSION = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARTWORK_PROCESS = "image/resize,m_lfit,w_1400,h_1400/format,jpg/quality,q_82";
const IMAGE_INFO_CACHE = new Map();
const CACHED_DETAIL_KEYS = [
  "shownotes_html",
  "highlights",
  "chapters",
  "show_rss",
  "summary",
  "audience",
  "school",
  "mentions",
  "ads",
  "notes_marks",
  "transcript_url",
  "audio_size",
  "artwork_url",
  "details_version",
  "shownotes_fetched",
];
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
          if (c.end_sec !== undefined && c.end_sec !== null && Number.isFinite(Number(c.end_sec))) {
            item.endTime = Math.floor(Number(c.end_sec));
          }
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

    const canonicalPath = reqUrl.pathname === "/rss.xml" ? "/rss.xml" : "/feed.xml";
    const cache = caches.default;
    const cacheKey = new Request(reqUrl.origin + canonicalPath, { method: "GET" });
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

    const selfUrl = reqUrl.origin + canonicalPath;
    const chaptersBase = reqUrl.origin + "/chapters/";
    let channelArtwork = "";
    for (const ep of episodes) {
      if (ep.artwork_url) {
        channelArtwork = ep.artwork_url;
        break;
      }
    }
    if (!channelArtwork && episodes.length) {
      const firstCover = episodes.find((e) => e.cover);
      if (firstCover) channelArtwork = ossResize(firstCover.cover);
    }
    const xml = renderRss(meta, episodes, selfUrl, chaptersBase, channelArtwork);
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
      for (const k of CACHED_DETAIL_KEYS) {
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

function unescapeHtml(str) {
  return String(str || "")
    .replaceAll("&quot;", '"')
    .replaceAll("&#34;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function stripHtml(str) {
  return unescapeHtml(String(str || "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeTimestamp(ts) {
  const raw = String(ts || "").trim();
  const hms = raw.match(/^(\d+):(\d{1,2}):(\d{1,2})$/);
  if (hms) {
    return `${String(Number(hms[1])).padStart(2, "0")}:${String(Number(hms[2])).padStart(2, "0")}:${String(Number(hms[3])).padStart(2, "0")}`;
  }
  const ms = raw.match(/^(\d+):(\d{1,2})$/);
  if (ms) {
    return `${String(Number(ms[1])).padStart(2, "0")}:${String(Number(ms[2])).padStart(2, "0")}`;
  }
  return raw;
}

function normalizeLeadingTimestamps(htmlText) {
  return String(htmlText || "").replace(
    /(^|<p\b[^>]*>|<li\b[^>]*>|<br\s*\/?>)(\s*)(\d):(\d{2}):(\d{2})(?=\s|[^\d:])/gi,
    (_m, prefix, ws, h, mi, s) => `${prefix}${ws}0${h}:${mi}:${s}`
  );
}

function enhanceImgTag(tag) {
  let inner = tag.replace(/\s*\/?>$/, "");
  if (!/max-width/i.test(inner)) {
    if (/\bstyle\s*=/i.test(inner)) {
      inner = inner.replace(
        /\bstyle=(["'])(.*?)\1/i,
        (_m, q, val) => `style=${q}${String(val).replace(/;+$/, "")};max-width:100%;height:auto;${q}`
      );
    } else {
      inner += ' style="max-width:100%;height:auto;"';
    }
  }
  if (!/\bloading\s*=/i.test(inner)) {
    inner += ' loading="lazy"';
  }
  return `${inner} />`;
}

function cleanShownotesCommon(rawHtml) {
  if (!rawHtml) return "";
  let cleaned = String(rawHtml);
  cleaned = cleaned.replace(/<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  cleaned = cleaned.replace(/<button\b[^>]*>([\s\S]*?)<\/button>/gi, (_m, inner) => inner.trim() || "");
  cleaned = cleaned.replace(/\s+(?:on[a-z]+|class|data-[\w-]+)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  cleaned = cleaned.replace(/(href|src)=(["'])(\/[^"']*)\2/gi, (_m, attr, q, p) => `${attr}=${q}${absUrl(p)}${q}`);
  cleaned = cleaned.replace(/<(\/?)b\b[^>]*>/gi, "<$1strong>");
  cleaned = cleaned.replace(/<(\/?)i\b[^>]*>/gi, "<$1em>");
  cleaned = cleaned.replace(/<br\b[^>]*>/gi, "<br/>");
  cleaned = cleaned.replace(/<\/?span\b[^>]*>/gi, "");
  cleaned = cleaned.replace(/<p\b[^>]*>\s*(?:<br\/>\s*)*<\/p>/gi, "");
  cleaned = cleaned.replace(/(?:<br\/>\s*){3,}/gi, "<br/><br/>");
  cleaned = cleaned.replace(/<li\b[^>]*>\s*<p\b[^>]*>([\s\S]*?)<\/p>\s*<\/li>/gi, "<li>$1</li>");
  cleaned = normalizeLeadingTimestamps(cleaned);
  return cleaned.trim();
}

function cleanNotesHtml(rawHtml) {
  const cleaned = cleanShownotesCommon(rawHtml);
  if (!cleaned) return "";
  return cleaned.replace(/<img\b[^>]*>/gi, (tag) => enhanceImgTag(tag)).trim();
}

function extractImgUrls(htmlText) {
  const urls = [];
  const imgRe = /<img\b[^>]*\bsrc=["']([^"']+)["']/gi;
  let m;
  while ((m = imgRe.exec(htmlText)) !== null) {
    const u = unescapeHtml(String(m[1] || "").trim());
    if (u && !urls.includes(u)) urls.push(u);
  }
  return urls;
}

function formatShownotesRich(rawHtml) {
  let cleaned = cleanShownotesCommon(rawHtml);
  if (!cleaned) return { html: "", imgUrls: [] };
  cleaned = cleaned.replace(/<(\/?)h[1-6]\b[^>]*>/gi, "<$1h3>");
  cleaned = cleaned.replace(/<hr\b[^>]*>/gi, "<hr/>");
  cleaned = cleaned.replace(/<img\b[^>]*>/gi, (tag) => enhanceImgTag(tag));
  cleaned = cleaned.replace(/<p\b[^>]*>\s*<\/p>/gi, "");
  return { html: cleaned.trim(), imgUrls: extractImgUrls(cleaned) };
}

function formatShownotesCompat(rawHtml) {
  let cleaned = cleanShownotesCommon(rawHtml);
  if (!cleaned) return "";
  cleaned = cleaned.replace(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi, (_m, inner) =>
    inner.trim() ? `<p><strong>${inner.trim()}</strong></p>` : ""
  );
  cleaned = cleaned.replace(/<hr\b[^>]*>/gi, "<p>──────────</p>");
  let imgCounter = 0;
  let inP = false;
  cleaned = cleaned
    .split(/(<\/?p\b[^>]*>|<img\b[^>]*>)/gi)
    .map((token) => {
      if (!token) return "";
      const low = token.toLowerCase();
      if (low.startsWith("<p")) {
        inP = true;
        return token;
      }
      if (low.startsWith("</p")) {
        inP = false;
        return token;
      }
      if (low.startsWith("<img")) {
        const sm = token.match(/\bsrc=["']([^"']+)["']/i);
        if (!sm) return "";
        const src = unescapeHtml(String(sm[1] || "").trim());
        if (!src) return "";
        imgCounter += 1;
        const link = `<a href="${escXml(src)}">[查看原节目图片 ${imgCounter}]</a>`;
        return inP ? `${link}<br/>` : `<p>${link}</p>`;
      }
      return token;
    })
    .join("");
  cleaned = cleaned.replace(/<br\/>\s*(?=<\/p>)/gi, "");
  cleaned = cleaned.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner) => {
    const trimmed = String(inner || "").trim();
    if (!trimmed) return "";
    if (/<p\b/i.test(trimmed)) {
      return trimmed.replace(/<p\b[^>]*>([\s\S]*?)<\/p>/gi, (_pm, pInner) =>
        pInner.trim() ? `<p>▎ ${pInner.trim()}</p>` : ""
      );
    }
    return `<p>▎ ${trimmed}</p>`;
  });
  cleaned = cleaned.replace(/<\s*(\/?)\s*([a-zA-Z0-9]+)\b([^>]*)>/g, (_m, slash, rawName, attrs) => {
    const name = rawName.toLowerCase();
    if (name === "br") return "<br/>";
    if (name === "p" || name === "ul" || name === "ol" || name === "li" || name === "strong" || name === "em") {
      return `<${slash}${name}>`;
    }
    if (name === "a") {
      if (slash) return "</a>";
      const hm = String(attrs || "").match(/\bhref=(["'])(.*?)\1/i);
      if (hm) return `<a href="${escXml(unescapeHtml(hm[2].trim()))}">`;
      return "<a>";
    }
    return "";
  });
  cleaned = cleaned.replace(/<p>\s*(?:<br\/>\s*)*<\/p>/gi, "");
  cleaned = cleaned.replace(/<a>([\s\S]*?)<\/a>/gi, "$1");
  cleaned = cleaned.replace(/(?:<br\/>\s*){3,}/gi, "<br/><br/>");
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
            end_sec: c.end !== undefined && c.end !== null && Number.isFinite(Number(c.end)) ? Math.floor(Number(c.end)) : null,
            title: String(c.title || "").trim(),
            summary: String(c.summary || "").trim(),
          }))
      : [];
    const audRaw = node.audience && typeof node.audience === "object" ? node.audience : {};
    const audience = {
      line: String(audRaw.line || "").trim(),
      who: String(audRaw.who || "").trim(),
    };
    const schoolRaw = node.school && typeof node.school === "object" ? node.school : {};
    const school = {
      label: String(schoolRaw.label || "").trim(),
      note: String(schoolRaw.note || "").trim(),
      pct: schoolRaw.pct !== undefined ? schoolRaw.pct : null,
    };
    const mentions = Array.isArray(node.mentions)
      ? node.mentions
          .filter((x) => x && x.name)
          .map((x) => ({
            at: String(x.at_text || "").trim(),
            name: String(x.name || "").trim(),
            note: String(x.note || "").trim(),
            word: String(x.word || "").trim(),
          }))
      : [];
    const ads = Array.isArray(node.ads)
      ? node.ads
          .filter((x) => x && (x.brand || x.summary))
          .map((x) => ({
            range: String(x.range || "").trim(),
            phrase: String(x.phrase || "").trim(),
            brand: String(x.brand || "").trim(),
            summary: String(x.summary || "").trim(),
          }))
      : [];
    const notes_marks = Array.isArray(node.notes_marks)
      ? node.notes_marks
          .filter((x) => x && x.label)
          .map((x) => ({ at: String(x.at_text || "").trim(), label: String(x.label || "").trim() }))
      : [];
    const podcastInfo = node.podcast && typeof node.podcast === "object" ? node.podcast : {};
    const whereInfo = node.where && typeof node.where === "object" ? node.where : {};
    return {
      shownotes_html: cleanNotesHtml(node.notes_html || ""),
      highlights,
      chapters,
      show_rss: String(podcastInfo.rss || whereInfo.rss || "").trim(),
      summary: String(node.summary || "").trim(),
      audience,
      school,
      mentions,
      ads,
      notes_marks,
      details_version: DETAILS_VERSION,
      shownotes_fetched: true,
    };
  } catch (_err) {
    return null;
  }
}

function isUuid(val) {
  return Boolean(val && UUID_RE.test(String(val).trim()));
}

function ossResize(cover) {
  if (!cover) return "";
  if (cover.includes("x-oss-process=")) return cover;
  if (!cover.includes("media-one.wavpub.com")) return cover;
  const sep = cover.includes("?") ? "&" : "?";
  return `${cover}${sep}x-oss-process=${ARTWORK_PROCESS}`;
}

async function artworkUrl(cover, minSize = 1400) {
  if (!cover) return "";
  if (cover.includes("x-oss-process=")) return cover;
  if (!cover.includes("media-one.wavpub.com")) return cover;
  let dims = IMAGE_INFO_CACHE.get(cover);
  if (dims === undefined) {
    try {
      const sep = cover.includes("?") ? "&" : "?";
      const ir = await fetch(`${cover}${sep}x-oss-process=image/info`, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; WavPubDiscoverRSS/1.0; +https://wav.pub/)" },
      });
      if (ir.ok) {
        const info = await ir.json();
        const w = Number(info?.ImageWidth?.value || 0);
        const h = Number(info?.ImageHeight?.value || 0);
        dims = w > 0 && h > 0 ? { w, h } : null;
      } else {
        dims = null;
      }
    } catch (_err) {
      dims = null;
    }
    IMAGE_INFO_CACHE.set(cover, dims);
  }
  if (dims === null) return cover;
  if (dims.w < minSize || dims.h < minSize) return "";
  return ossResize(cover);
}

async function resolveAudioSize(ep) {
  const existing = Number(ep.audio_size || 0);
  if (existing > 0) return existing;
  if (!ep.audio_url) return 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const hr = await fetch(ep.audio_url, {
        method: "HEAD",
        headers: { "User-Agent": "Mozilla/5.0 (compatible; WavPubDiscoverRSS/1.0; +https://wav.pub/)" },
      });
      const cl = hr.headers.get("Content-Length");
      if (cl && /^\d+$/.test(cl) && Number(cl) > 0) {
        ep.audio_size = Number(cl);
        return ep.audio_size;
      }
    } catch (_err) {
      // retry
    }
  }
  return 0;
}

async function resolveTranscriptUrl(ep, rssCache) {
  const epUuid = String(ep.id || "").trim();
  if (!isUuid(epUuid)) return "";
  const showRss = String(ep.show_rss || "").trim();
  if (showRss.includes("proxy.wavpub.com")) {
    if (!rssCache.has(showRss)) {
      try {
        const rssResp = await fetch(showRss, { headers: { "User-Agent": "Mozilla/5.0 (compatible; WavPubDiscoverRSS/1.0; +https://wav.pub/)" } });
        rssCache.set(showRss, rssResp.ok ? await rssResp.text() : "");
      } catch (_err) {
        rssCache.set(showRss, "");
      }
    }
    const xml = rssCache.get(showRss) || "";
    if (xml) {
      // Match item block containing this episode uuid and pull podcast:transcript url
      const itemBlocks = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
      for (const block of itemBlocks) {
        if (block.includes(epUuid)) {
          const tr = block.match(/<podcast:transcript\b[^>]*\burl=["']([^"']+)["']/i);
          if (tr && tr[1]) return tr[1].trim();
        }
      }
      const pg = xml.match(/<podcast:guid>([^<]+)<\/podcast:guid>/i);
      if (pg && isUuid(pg[1])) {
        return `https://wav.pub/feed/${pg[1].trim()}/transcripts/${epUuid}.vtt`;
      }
    }
  }
  let pubSlug = "";
  try {
    const p = new URL(String(ep.podcast_url || "")).pathname.replace(/\/+$/, "");
    pubSlug = p.split("/").pop() || "";
  } catch (_err) {
    pubSlug = "";
  }
  if (!isUuid(pubSlug)) return "";
  const candidate = `https://wav.pub/feed/${pubSlug}/transcripts/${epUuid}.vtt`;
  try {
    const hr = await fetch(candidate, {
      method: "HEAD",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; WavPubDiscoverRSS/1.0; +https://wav.pub/)" },
    });
    const ct = String(hr.headers.get("Content-Type") || "").toLowerCase();
    if (hr.ok && ct.includes("text/vtt")) return candidate;
  } catch (_err) {
    return "";
  }
  return "";
}

async function enrichWithShownotes(episodes, limit = 8) {
  let fetched = 0;
  const rssCache = new Map();
  for (const ep of episodes) {
    if (ep.shownotes_fetched && ep.details_version === DETAILS_VERSION) {
      await resolveAudioSize(ep);
      continue;
    }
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
        const transcriptUrl = await resolveTranscriptUrl(ep, rssCache);
        if (transcriptUrl) ep.transcript_url = transcriptUrl;
        const art = await artworkUrl(ep.cover || "", 1400);
        if (art) ep.artwork_url = art;
        await resolveAudioSize(ep);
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

function buildItemHtml(ep, mode = "rich") {
  const rich = mode === "rich";
  const parts = [];
  if (rich && ep.cover) {
    parts.push(
      `<p><img src="${escXml(ep.cover)}" alt="${escXml(ep.podcast_title || "封面")}" style="max-width:320px;height:auto;border-radius:8px;" loading="lazy" /></p>`
    );
  }
  const bits = [];
  if (ep.is_hero) bits.push("<strong>今日首推</strong>");
  if (ep.podcast_title) {
    bits.push(ep.podcast_url ? `<a href="${escXml(ep.podcast_url)}">${escXml(ep.podcast_title)}</a>` : escXml(ep.podcast_title));
  }
  if (ep.pub_date_orig) bits.push(`原发布于 ${escXml(ep.pub_date_orig)}`);
  if (ep.dur_text) bits.push(escXml(ep.dur_text));
  if (ep.category) bits.push(`分类：${escXml(ep.category)}`);
  if (ep.dims && ep.dims.length) bits.push(`声湃维度：${escXml(ep.dims.join(" / "))}`);
  if (bits.length) parts.push(`<p>${bits.join(" · ")}</p>`);

  const divider = rich ? "<hr/>" : "<p>──────────</p>";
  const sectionHeading = (text) => (rich ? `<h3>${text}</h3>` : `<p><strong>${text}</strong></p>`);

  // 1. Original show notes (same label as WavPub detail page)
  parts.push(divider);
  parts.push(sectionHeading("创作者写的节目说明（原节目 Shownotes）"));
  if (ep.shownotes_html) {
    if (rich) {
      const { html: richNotes, imgUrls } = formatShownotesRich(ep.shownotes_html);
      parts.push(richNotes);
      if (imgUrls.length) {
        const imgLinks = imgUrls.map((u, i) => `<a href="${escXml(u)}">图片 ${i + 1}</a>`);
        parts.push(`<p><em>原节目图片（若客户端未显示内嵌图片，可点击查看）：</em>${imgLinks.join(" | ")}</p>`);
      }
    } else {
      parts.push(formatShownotesCompat(ep.shownotes_html));
    }
  } else {
    parts.push(`<p><em>原节目未提供文字 Shownotes。</em></p>`);
  }

  // 2. WavPub AI recommendation & analysis, mirroring detail page order/names
  parts.push(divider);
  parts.push(sectionHeading("声湃 AI 推荐与精读"));
  parts.push(`<p><em>以下内容由声湃（wav.pub）AI 生成，非原节目 Shownotes。</em></p>`);

  if (ep.highlights && ep.highlights.length) {
    const hItems = ep.highlights
      .filter((h) => h && h.text)
      .map((h) => `<li><strong>${escXml(h.label || "亮点")}：</strong>${escXml(h.text)}</li>`);
    if (hItems.length) parts.push(`<p><strong>本期看点</strong></p><ul>${hItems.join("")}</ul>`);
  }

  if (ep.why) parts.push(`<p><strong>为什么值得听</strong></p><p>${escXml(ep.why)}</p>`);
  if (ep.summary) parts.push(`<p><strong>本期概要</strong></p><p>${escXml(ep.summary)}</p>`);

  if (ep.chapters && ep.chapters.length) {
    const chLines = ep.chapters
      .filter((c) => c && c.title)
      .map((c) => {
        const atNorm = normalizeTimestamp(c.at || "");
        const at = atNorm ? `${escXml(atNorm)} ` : "";
        const sum = c.summary ? ` — ${escXml(c.summary)}` : "";
        return `<li>${at}${escXml(c.title)}${sum}</li>`;
      });
    if (chLines.length) parts.push(`<p><strong>章节</strong></p><ul>${chLines.join("")}</ul>`);
  }

  if (ep.mentions && ep.mentions.length) {
    const mItems = ep.mentions
      .filter((m) => m && m.name)
      .slice(0, 12)
      .map((m) => {
        const atNorm = normalizeTimestamp(m.at || "");
        const at = atNorm ? `${escXml(atNorm)} ` : "";
        const name = `<strong>${escXml(m.name)}</strong>`;
        const word = m.word ? `（${escXml(m.word)}）` : "";
        const note = m.note ? ` — ${escXml(m.note)}` : "";
        return `<li>${at}${name}${word}${note}</li>`;
      });
    if (mItems.length) parts.push(`<p><strong>本期提到的品牌与产品</strong></p><ul>${mItems.join("")}</ul>`);
  }

  if (ep.ads && ep.ads.length) {
    const adItems = ep.ads
      .filter((ad) => ad && typeof ad === "object")
      .map((ad) => {
        const adBits = [ad.range, ad.phrase, ad.brand].map((x) => String(x || "").trim()).filter(Boolean);
        const adText = adBits.map((x) => escXml(x)).join(" · ");
        const adSum = ad.summary ? ` — ${escXml(ad.summary)}` : "";
        return adText || adSum ? `<li>${adText}${adSum}</li>` : "";
      })
      .filter(Boolean);
    if (adItems.length) parts.push(`<p><strong>商业合作</strong></p><ul>${adItems.join("")}</ul>`);
  }

  const aud = ep.audience && typeof ep.audience === "object" ? ep.audience : {};
  const audLine = String(aud.line || "").trim();
  const audWho = String(aud.who || "").trim();
  if (audLine || audWho) {
    const audParts = [];
    if (audLine) audParts.push(escXml(audLine));
    if (audWho) audParts.push(`适合：${escXml(audWho)}`);
    parts.push(`<p><strong>这一期适合谁</strong></p><p>${audParts.join("<br/>")}</p>`);
  }

  const sch = ep.school && typeof ep.school === "object" ? ep.school : {};
  const schLabel = String(sch.label || "").trim();
  if (schLabel) {
    const pct = sch.pct !== undefined && sch.pct !== null ? `（${sch.pct}%）` : "";
    const note = sch.note ? `：${escXml(sch.note)}` : "";
    parts.push(`<p><strong>这一期偏哪一派</strong></p><p>${escXml(schLabel)}${pct}${note}</p>`);
  }

  const links = [`<a href="${escXml(ep.url)}">在声湃查看详情与完整图文</a>`];
  if (ep.platform_url && ep.platform_label) {
    links.push(`<a href="${escXml(ep.platform_url)}">在${escXml(ep.platform_label)}播放</a>`);
  }
  if (ep.show_rss) {
    links.push(`<a href="${escXml(ep.show_rss)}">原节目 RSS</a>`);
  }
  if (ep.transcript_url) {
    links.push(`<a href="${escXml(ep.transcript_url)}">WebVTT 逐字稿</a>`);
  }
  parts.push(`<p><strong>在哪里听</strong></p><p>${links.join(" | ")}</p>`);
  return parts.join("\n");
}

function buildSubtitle(ep) {
  const text = stripHtml(ep.why || ep.summary || "");
  if (text.length > 120) return text.slice(0, 119).replace(/[，。；、,.;\s]+$/g, "") + "…";
  return text;
}

function buildPlainSummary(ep) {
  const bits = [];
  if (ep.podcast_title) bits.push(`【${stripHtml(ep.podcast_title)}】`);
  if (ep.why) bits.push(stripHtml(ep.why));
  if (ep.summary) bits.push(stripHtml(ep.summary));
  else if (ep.pub_date_orig && !ep.why) bits.push(`发布日期：${ep.pub_date_orig}`);
  const text = bits.filter(Boolean).join(" ");
  if (text.length > 4000) return text.slice(0, 3999).trimEnd() + "…";
  return text;
}

function renderRss(meta, episodes, feedUrl, chaptersBase = "", channelArtwork = "") {
  const title = "声湃 · 每日发现";
  const link = "https://wav.pub/";
  const desc = "聚合声湃（wav.pub）每日发现的值得听的中文播客单集。音频直连官方地址播放，详情与更多节目请访问声湃官网。";
  const lastBuild = new Date(Date.parse(meta.generated_at) || Date.now()).toUTCString();
  const cover = channelArtwork || (episodes.find((e) => e.cover) || {}).cover || "";

  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0"',
    '  xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"',
    '  xmlns:atom="http://www.w3.org/2005/Atom"',
    '  xmlns:content="http://purl.org/rss/1.0/modules/content/"',
    '  xmlns:psc="http://podlove.org/simple-chapters"',
    '  xmlns:podcast="https://podcastindex.org/namespace/1.0">',
    "  <channel>",
    `    <title>${escXml(title)}</title>`,
    `    <link>${escXml(link)}</link>`,
    `    <description>${escXml(desc)}</description>`,
    `    <language>zh-cn</language>`,
    "    <copyright>原节目内容版权归各播客创作者所有；声湃（wav.pub）推荐与 AI 精读内容版权归声湃所有。</copyright>",
    `    <lastBuildDate>${escXml(lastBuild)}</lastBuildDate>`,
    "    <generator>wavpub-discover-rss-worker</generator>",
    "    <itunes:author>声湃 WavPub (非官方聚合)</itunes:author>",
    "    <itunes:owner>",
    "      <itunes:name>声湃每日发现（非官方聚合）</itunes:name>",
    "      <itunes:email>lucaslee1213@users.noreply.github.com</itunes:email>",
    "    </itunes:owner>",
    "    <itunes:type>episodic</itunes:type>",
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
    const compatHtml = buildItemHtml(ep, "compat");
    const richHtml = buildItemHtml(ep, "rich");
    const summary = buildPlainSummary(ep);
    const subtitle = buildSubtitle(ep);
    const dur = formatDuration(ep.duration_sec);

    out.push("    <item>");
    out.push(`      <title>${escXml(itemTitle)}</title>`);
    out.push(`      <link>${escXml(ep.url)}</link>`);
    out.push(`      <guid isPermaLink="true">${escXml(ep.url)}</guid>`);
    out.push(`      <pubDate>${escXml(pubDate)}</pubDate>`);
    out.push(`      <description>${cdata(compatHtml)}</description>`);
    out.push(`      <content:encoded>${cdata(richHtml)}</content:encoded>`);
    if (ep.podcast_title) out.push(`      <itunes:author>${escXml(ep.podcast_title)}</itunes:author>`);
    out.push("      <itunes:episodeType>full</itunes:episodeType>");
    if (subtitle) out.push(`      <itunes:subtitle>${escXml(subtitle)}</itunes:subtitle>`);
    if (summary) out.push(`      <itunes:summary>${escXml(summary)}</itunes:summary>`);
    if (ep.category) out.push(`      <category>${escXml(ep.category)}</category>`);
    if (ep.artwork_url) out.push(`      <itunes:image href="${escXml(ep.artwork_url)}"/>`);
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
      out.push(`      <enclosure url="${escXml(ep.audio_url)}" length="${Number(ep.audio_size || 0)}" type="${escXml(ep.audio_type || "audio/mp4")}"/>`);
    }
    if (ep.transcript_url) {
      out.push(`      <podcast:transcript url="${escXml(ep.transcript_url)}" type="text/vtt" language="zh-CN" rel="captions"/>`);
    }
    out.push("    </item>");
  }

  out.push("  </channel>", "</rss>", "");
  return out.join("\n");
}
