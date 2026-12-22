#!/usr/bin/env python3
"""Generate a Podcast RSS 2.0 + iTunes feed from wav.pub/#discover (今日发现).

Zero external dependencies (Python 3.9+ stdlib only).
Only fetches the public SSR HTML of https://wav.pub/ and never downloads or
proxies audio files from tk.wavpub.com — podcast clients stream directly from
the official tk.wavpub.com URLs as recommended by https://wav.pub/about/partner.
"""

from __future__ import annotations

import argparse
import datetime as dt
import email.utils
import html as html_lib
import json
import mimetypes
import pathlib
import re
import sys
import time
import urllib.parse
import urllib.request
import xml.sax.saxutils as xml_utils
from typing import Any

SITE_URL = "https://wav.pub/"
DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; WavPubDiscoverRSS/1.0; +https://wav.pub/)"
MAX_HISTORY_ITEMS = 120
BEIJING_TZ = dt.timezone(dt.timedelta(hours=8))

MIME_OVERRIDES = {
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".mp3": "audio/mpeg",
    ".aac": "audio/aac",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".wav": "audio/wav",
}


def fetch_html(url: str = SITE_URL, timeout: int = 20) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept": "text/html,application/xhtml+xml",
            "Accept-Language": "zh-CN,zh;q=0.9",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        charset = resp.headers.get_content_charset() or "utf-8"
        return resp.read().decode(charset, errors="replace")


def _decode_nuxt_array(arr: list[Any]) -> Any:
    """Resolve Nuxt 3 / devalue flat-array serialized payload."""
    special_wrappers = {"Reactive", "ShallowReactive", "Ref", "ShallowRef", "Set", "Date", "URL"}

    def resolve(val: Any, seen: frozenset[int] = frozenset()) -> Any:
        if isinstance(val, int) and not isinstance(val, bool) and 0 <= val < len(arr):
            if val in seen:
                return None
            target = arr[val]
            if isinstance(target, (dict, list)):
                return resolve(target, seen | {val})
            return target
        if isinstance(val, list):
            if len(val) == 2 and isinstance(val[0], str) and val[0] in special_wrappers:
                return resolve(val[1], seen)
            return [resolve(x, seen) for x in val]
        if isinstance(val, dict):
            return {k: resolve(v, seen) for k, v in val.items()}
        return val

    def find_home_node(node: Any) -> dict[str, Any] | None:
        if isinstance(node, dict):
            if "discover" in node and "hero" in node and isinstance(node["discover"], list):
                return node
            for v in node.values():
                found = find_home_node(v)
                if found is not None:
                    return found
        elif isinstance(node, list):
            for item in node:
                found = find_home_node(item)
                if found is not None:
                    return found
        return None

    # Locate the raw dict containing both "hero" and "discover" before deep expansion
    for item in arr:
        if isinstance(item, dict) and "hero" in item and "discover" in item:
            return resolve(item)

    if arr:
        return find_home_node(resolve(arr[0]))
    return None


def _decode_nuxt_episode_node(arr: list[Any]) -> dict[str, Any] | None:
    """Resolve the episode detail object inside a /e/{id} page __NUXT_DATA__ payload."""
    special_wrappers = {"Reactive", "ShallowReactive", "Ref", "ShallowRef", "Set", "Date", "URL"}

    def resolve(val: Any, seen: frozenset[int] = frozenset()) -> Any:
        if isinstance(val, int) and not isinstance(val, bool) and 0 <= val < len(arr):
            if val in seen:
                return None
            target = arr[val]
            if isinstance(target, (dict, list)):
                return resolve(target, seen | {val})
            return target
        if isinstance(val, list):
            if len(val) == 2 and isinstance(val[0], str) and val[0] in special_wrappers:
                return resolve(val[1], seen)
            return [resolve(x, seen) for x in val]
        if isinstance(val, dict):
            return {k: resolve(v, seen) for k, v in val.items()}
        return val

    for item in arr:
        if isinstance(item, dict) and "notes_html" in item and "episode" in item:
            return resolve(item)
    return None


def clean_notes_html(raw_html: str, base_url: str = SITE_URL) -> str:
    """Clean wav.pub episode notes_html for standard podcast/RSS clients."""
    if not raw_html:
        return ""
    cleaned = raw_html
    # Drop embedded interactive/decorative blocks defensively
    cleaned = re.sub(r"<(script|style|svg)\b[^>]*>.*?</\1>", "", cleaned, flags=re.S | re.I)
    # Turn play-timestamp buttons into plain timestamps so podcast clients auto-link and seek in-app
    cleaned = re.sub(
        r"<button\b[^>]*>(.*?)</button>",
        lambda m: m.group(1).strip() if m.group(1).strip() else "",
        cleaned,
        flags=re.S | re.I,
    )
    # Remove any inline event handlers (defensive)
    cleaned = re.sub(r'\s+on[a-z]+\s*=\s*(?:"[^"]*"|\'[^\']*\'|[^\s>]+)', "", cleaned, flags=re.I)
    # Resolve relative links against wav.pub
    cleaned = re.sub(
        r'(href|src)=([\'"])(/[^\'"]*)\2',
        lambda m: f'{m.group(1)}={m.group(2)}{urllib.parse.urljoin(base_url, m.group(3))}{m.group(2)}',
        cleaned,
        flags=re.I,
    )
    return cleaned.strip()


def extract_episode_details(page_html: str) -> dict[str, Any]:
    """Extract original show notes HTML, highlights, chapters, and show RSS from an episode page."""
    match = re.search(
        r'<script[^>]*id="__NUXT_DATA__"[^>]*>(.*?)</script>',
        page_html,
        flags=re.S | re.I,
    )
    if not match:
        return {}
    try:
        payload = json.loads(match.group(1))
    except (json.JSONDecodeError, ValueError):
        return {}
    if not isinstance(payload, list):
        return {}

    node = _decode_nuxt_episode_node(payload)
    if not isinstance(node, dict):
        return {}

    notes_html = clean_notes_html(str(node.get("notes_html") or ""))

    highlights: list[dict[str, str]] = []
    for h in node.get("highlights") or []:
        if isinstance(h, dict) and h.get("text"):
            highlights.append(
                {
                    "label": str(h.get("label") or "").strip(),
                    "text": str(h.get("text") or "").strip(),
                }
            )

    chapters: list[dict[str, Any]] = []
    for ch in node.get("chapters") or []:
        if isinstance(ch, dict) and ch.get("title"):
            try:
                at_sec = int(ch.get("at") or 0)
            except (TypeError, ValueError):
                at_sec = 0
            chapters.append(
                {
                    "at": str(ch.get("at_text") or "").strip(),
                    "at_sec": at_sec,
                    "title": str(ch.get("title") or "").strip(),
                    "summary": str(ch.get("summary") or "").strip(),
                }
            )

    podcast_info = node.get("podcast") if isinstance(node.get("podcast"), dict) else {}
    where_info = node.get("where") if isinstance(node.get("where"), dict) else {}
    show_rss = str(podcast_info.get("rss") or where_info.get("rss") or "").strip()

    return {
        "shownotes_html": notes_html,
        "highlights": highlights,
        "chapters": chapters,
        "show_rss": show_rss,
        "shownotes_fetched": True,
    }


def enrich_with_shownotes(
    episodes: list[dict[str, Any]],
    delay_sec: float = 0.3,
    limit: int = 12,
) -> int:
    """Fetch original show notes for episodes not yet cached. Returns count fetched."""
    fetched = 0
    for ep in episodes:
        if ep.get("shownotes_fetched"):
            continue
        url = ep.get("url") or ""
        if not url.startswith("http"):
            continue
        if fetched >= limit:
            break
        if fetched > 0 and delay_sec > 0:
            time.sleep(delay_sec)
        try:
            ep_html = fetch_html(url, timeout=20)
            details = extract_episode_details(ep_html)
            if details:
                ep.update(details)
                fetched += 1
        except Exception as exc:
            print(f"[warn] Failed to fetch shownotes for {url}: {exc}", file=sys.stderr)
    return fetched


def parse_iso_datetime(value: str | None) -> dt.datetime:
    if not value:
        return dt.datetime.now(BEIJING_TZ)
    cleaned = value.strip()
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1] + "+00:00"
    # Python 3.9/3.10 compatibility for nanoseconds (9 fractional digits)
    cleaned = re.sub(r"(\.\d{6})\d+", r"\1", cleaned)
    try:
        parsed = dt.datetime.fromisoformat(cleaned)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=BEIJING_TZ)
        return parsed
    except ValueError:
        try:
            date_only = dt.date.fromisoformat(cleaned[:10])
            return dt.datetime(date_only.year, date_only.month, date_only.day, 9, 0, tzinfo=BEIJING_TZ)
        except ValueError:
            return dt.datetime.now(BEIJING_TZ)


def infer_mime_type(audio_url: str) -> str:
    path = urllib.parse.urlparse(audio_url).path.lower()
    for ext, mime in MIME_OVERRIDES.items():
        if path.endswith(ext):
            return mime
    guessed, _ = mimetypes.guess_type(path)
    return guessed or "audio/mp4"


def format_duration(seconds: int | float | None) -> str:
    if not seconds or seconds <= 0:
        return ""
    total = int(round(seconds))
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h:02d}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"


def chapter_start_seconds(ch: dict[str, Any]) -> int:
    """Return chapter start time in seconds from at_sec or HH:MM:SS / MM:SS string."""
    raw_sec = ch.get("at_sec")
    if raw_sec is not None:
        try:
            return max(0, int(float(raw_sec)))
        except (TypeError, ValueError):
            pass
    at_text = str(ch.get("at") or "").strip()
    if not at_text:
        return 0
    seg = at_text.split(":")
    try:
        nums = [int(float(x)) for x in seg]
        if len(nums) == 3:
            return max(0, nums[0] * 3600 + nums[1] * 60 + nums[2])
        if len(nums) == 2:
            return max(0, nums[0] * 60 + nums[1])
        if len(nums) == 1:
            return max(0, nums[0])
    except (ValueError, IndexError):
        pass
    return 0


def episode_slug(ep: dict[str, Any]) -> str:
    """URL-safe unique slug derived from the episode page URL basename."""
    path = urllib.parse.urlparse(str(ep.get("url") or "")).path.rstrip("/")
    candidate = path.rsplit("/", 1)[-1] if path else ""
    candidate = re.sub(r"[^A-Za-z0-9._-]+", "_", candidate)
    return candidate or re.sub(r"[^A-Za-z0-9._-]+", "_", str(ep.get("id") or "episode"))


def absolute_url(path_or_url: str | None, base: str = SITE_URL) -> str:
    if not path_or_url:
        return ""
    return urllib.parse.urljoin(base, path_or_url)


def normalize_episode(raw: dict[str, Any], discovered_at: dt.datetime, position: int) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    title = (raw.get("title") or "").strip()
    ep_url = absolute_url(raw.get("url"))
    if not title or not ep_url:
        return None

    podcast = raw.get("podcast") if isinstance(raw.get("podcast"), dict) else {}
    player = raw.get("player") if isinstance(raw.get("player"), dict) else {}
    cat = raw.get("cat") if isinstance(raw.get("cat"), dict) else {}
    platform = raw.get("platform") if isinstance(raw.get("platform"), dict) else {}

    audio_url = (player.get("src") or "").strip()
    duration_sec = player.get("duration_sec") or raw.get("duration_sec") or 0
    try:
        duration_sec = int(duration_sec)
    except (TypeError, ValueError):
        duration_sec = 0

    # Offset pub_date slightly per position so hero (#0) sorts first in podcast apps
    sort_dt = discovered_at - dt.timedelta(seconds=position * 60)

    facts_lines: list[str] = []
    for fact in raw.get("facts") or []:
        if not isinstance(fact, dict):
            continue
        text = "".join(str(fact.get(k) or "") for k in ("pre", "b", "post")).strip()
        if text:
            facts_lines.append(text)

    dims = [str(d).strip() for d in (raw.get("dims") or []) if str(d).strip()]

    return {
        "id": str(raw.get("id") or raw.get("download_id") or ep_url),
        "title": title,
        "podcast_title": (podcast.get("title") or "").strip(),
        "podcast_url": absolute_url(podcast.get("url")),
        "url": ep_url,
        "audio_url": audio_url,
        "audio_type": infer_mime_type(audio_url) if audio_url else "",
        "duration_sec": duration_sec,
        "pub_date_orig": str(raw.get("pub_date") or "").strip(),
        "date_text": str(raw.get("date_text") or "").strip(),
        "dur_text": str(raw.get("dur_text") or "").strip(),
        "cover": absolute_url(raw.get("cover")),
        "why": str(raw.get("why") or "").strip(),
        "category": str(cat.get("name") or "").strip(),
        "dims": dims,
        "facts": facts_lines,
        "platform_label": str(platform.get("label") or "").strip(),
        "platform_url": absolute_url(platform.get("url")),
        "is_hero": position == 0,
        "discovered_at": sort_dt.isoformat(),
    }


def parse_jsonld_fallback(page_html: str) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Fallback parser using Schema.org JSON-LD when __NUXT_DATA__ is unavailable."""
    blocks = re.findall(
        r'<script[^>]*type=["\']application/ld\+json["\'][^>]*>(.*?)</script>',
        page_html,
        flags=re.S | re.I,
    )
    now = dt.datetime.now(BEIJING_TZ)
    items: list[dict[str, Any]] = []
    for block in blocks:
        try:
            data = json.loads(block)
        except json.JSONDecodeError:
            continue
        graph = data.get("@graph", [data]) if isinstance(data, dict) else []
        for node in graph:
            if not isinstance(node, dict) or node.get("@type") != "ItemList":
                continue
            if node.get("name") != "今日发现":
                continue
            for idx, entry in enumerate(node.get("itemListElement") or []):
                ep = entry.get("item") if isinstance(entry, dict) else None
                if not isinstance(ep, dict):
                    continue
                series = ep.get("partOfSeries") if isinstance(ep.get("partOfSeries"), dict) else {}
                ep_url = absolute_url(ep.get("url"))
                items.append(
                    {
                        "id": ep_url,
                        "title": (ep.get("name") or "").strip(),
                        "podcast_title": (series.get("name") or "").strip(),
                        "podcast_url": absolute_url(series.get("url")),
                        "url": ep_url,
                        "audio_url": "",
                        "audio_type": "",
                        "duration_sec": 0,
                        "pub_date_orig": str(ep.get("datePublished") or "").strip(),
                        "date_text": "",
                        "dur_text": "",
                        "cover": "",
                        "why": "",
                        "category": "",
                        "dims": [],
                        "facts": [],
                        "platform_label": "",
                        "platform_url": "",
                        "is_hero": idx == 0,
                        "discovered_at": (now - dt.timedelta(seconds=idx * 60)).isoformat(),
                    }
                )
    return {"generated_at": now.isoformat(), "batch_label": ""}, items


def extract_discover(page_html: str) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    match = re.search(
        r'<script[^>]*id="__NUXT_DATA__"[^>]*>(.*?)</script>',
        page_html,
        flags=re.S | re.I,
    )
    if match:
        try:
            payload = json.loads(match.group(1))
            if isinstance(payload, list):
                home = _decode_nuxt_array(payload)
                if isinstance(home, dict):
                    site = home.get("site") if isinstance(home.get("site"), dict) else {}
                    batch = home.get("batch") if isinstance(home.get("batch"), dict) else {}
                    generated_at = parse_iso_datetime(site.get("generated_at"))

                    raw_eps: list[dict[str, Any]] = []
                    if isinstance(home.get("hero"), dict):
                        raw_eps.append(home["hero"])
                    if isinstance(home.get("discover"), list):
                        raw_eps.extend([x for x in home["discover"] if isinstance(x, dict)])

                    seen_ids: set[str] = set()
                    episodes: list[dict[str, Any]] = []
                    for idx, raw in enumerate(raw_eps):
                        norm = normalize_episode(raw, generated_at, idx)
                        if norm and norm["id"] not in seen_ids:
                            seen_ids.add(norm["id"])
                            episodes.append(norm)

                    if episodes:
                        meta = {
                            "generated_at": generated_at.isoformat(),
                            "batch_label": str(batch.get("label") or "").strip(),
                            "base": str(site.get("base") or SITE_URL).rstrip("/") + "/",
                        }
                        return meta, episodes
        except (json.JSONDecodeError, ValueError, TypeError) as exc:
            print(f"[warn] Failed to parse __NUXT_DATA__, falling back to JSON-LD: {exc}", file=sys.stderr)

    return parse_jsonld_fallback(page_html)


def load_history(path: pathlib.Path | None) -> list[dict[str, Any]]:
    if not path or not path.exists():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except (json.JSONDecodeError, OSError):
        return []


def merge_episodes(
    new_items: list[dict[str, Any]],
    history: list[dict[str, Any]],
    max_items: int = MAX_HISTORY_ITEMS,
) -> list[dict[str, Any]]:
    """Merge newly discovered episodes with history, preserving original discovered_at."""
    by_id: dict[str, dict[str, Any]] = {}
    for item in history:
        if isinstance(item, dict) and item.get("id"):
            by_id[str(item["id"])] = item

    for item in new_items:
        eid = str(item["id"])
        if eid in by_id:
            existing = by_id[eid]
            # Keep the earliest discovered_at and cached shownotes so we don't re-fetch
            merged = dict(item)
            if existing.get("discovered_at"):
                merged["discovered_at"] = existing["discovered_at"]
            for cached_key in ("shownotes_html", "highlights", "chapters", "show_rss", "shownotes_fetched"):
                if cached_key in existing:
                    merged[cached_key] = existing[cached_key]
            by_id[eid] = merged
        else:
            by_id[eid] = item

    merged_list = list(by_id.values())
    merged_list.sort(
        key=lambda x: parse_iso_datetime(x.get("discovered_at") or x.get("pub_date_orig")),
        reverse=True,
    )
    return merged_list[:max_items]


def build_item_html(ep: dict[str, Any]) -> str:
    parts: list[str] = []
    if ep.get("cover"):
        parts.append(
            f'<p><img src="{html_lib.escape(ep["cover"], quote=True)}" alt="" style="max-width:320px;border-radius:8px;" /></p>'
        )

    header_bits = []
    if ep.get("podcast_title"):
        if ep.get("podcast_url"):
            header_bits.append(
                f'<a href="{html_lib.escape(ep["podcast_url"], quote=True)}">{html_lib.escape(ep["podcast_title"])}</a>'
            )
        else:
            header_bits.append(html_lib.escape(ep["podcast_title"]))
    if ep.get("pub_date_orig"):
        header_bits.append(f'原发布于 {html_lib.escape(ep["pub_date_orig"])}')
    if ep.get("dur_text"):
        header_bits.append(html_lib.escape(ep["dur_text"]))
    if ep.get("category"):
        header_bits.append(f'分类：{html_lib.escape(ep["category"])}')
    if ep.get("is_hero"):
        header_bits.insert(0, "<strong>今日首推</strong>")
    if header_bits:
        parts.append("<p>" + " · ".join(header_bits) + "</p>")

    if ep.get("why"):
        parts.append(f"<p>{html_lib.escape(ep['why'])}</p>")

    if ep.get("dims"):
        parts.append(
            "<p><strong>入选亮点：</strong>" + html_lib.escape(" / ".join(ep["dims"])) + "</p>"
        )

    if ep.get("facts"):
        li = "".join(f"<li>{html_lib.escape(f)}</li>" for f in ep["facts"])
        parts.append(f"<ul>{li}</ul>")

    highlights = ep.get("highlights") or []
    if highlights:
        h_items = []
        for h in highlights:
            if not isinstance(h, dict) or not h.get("text"):
                continue
            label = html_lib.escape(h.get("label") or "亮点")
            text = html_lib.escape(h.get("text") or "")
            h_items.append(f"<li><strong>{label}：</strong>{text}</li>")
        if h_items:
            parts.append("<h3>本期亮点</h3><ul>" + "".join(h_items) + "</ul>")

    if ep.get("shownotes_html"):
        parts.append("<hr/><h3>原节目 Shownotes</h3>")
        parts.append(ep["shownotes_html"])
    elif ep.get("chapters"):
        ch_items = []
        for ch in ep["chapters"]:
            if not isinstance(ch, dict) or not ch.get("title"):
                continue
            at = f"{html_lib.escape(ch['at'])} " if ch.get("at") else ""
            title = html_lib.escape(ch["title"])
            summary = f" — {html_lib.escape(ch['summary'])}" if ch.get("summary") else ""
            ch_items.append(f"<li>{at}{title}{summary}</li>")
        if ch_items:
            parts.append("<hr/><h3>章节概要</h3><ul>" + "".join(ch_items) + "</ul>")

    # Plain-text chapter timestamps (no external <a> links) so podcast clients
    # auto-detect them and seek inside the current episode player.
    ch_lines = []
    for ch in ep.get("chapters") or []:
        if not isinstance(ch, dict) or not ch.get("title"):
            continue
        at_text = str(ch.get("at") or "").strip()
        title_html = html_lib.escape(ch["title"])
        summary_html = f" — {html_lib.escape(ch['summary'])}" if ch.get("summary") else ""
        prefix = f"{html_lib.escape(at_text)} " if at_text else ""
        ch_lines.append(f"<li>{prefix}{title_html}{summary_html}</li>")
    if ch_lines:
        parts.append("<hr/><h3>章节时间线</h3><ul>" + "".join(ch_lines) + "</ul>")

    links = [f'<a href="{html_lib.escape(ep["url"], quote=True)}">在声湃查看详情与文字精读</a>']
    if ep.get("platform_url") and ep.get("platform_label"):
        links.append(
            f'<a href="{html_lib.escape(ep["platform_url"], quote=True)}">前往{html_lib.escape(ep["platform_label"])}收听</a>'
        )
    if ep.get("show_rss"):
        links.append(
            f'<a href="{html_lib.escape(ep["show_rss"], quote=True)}">原节目 RSS</a>'
        )
    parts.append("<hr/><p>" + " | ".join(links) + "</p>")
    return "\n".join(parts)


def build_plain_summary(ep: dict[str, Any]) -> str:
    bits = []
    if ep.get("podcast_title"):
        bits.append(f"【{ep['podcast_title']}】")
    if ep.get("why"):
        bits.append(ep["why"])
    elif ep.get("pub_date_orig"):
        bits.append(f"发布日期：{ep['pub_date_orig']}")
    return " ".join(bits)


def wrap_cdata(text: str) -> str:
    return "<![CDATA[" + text.replace("]]>", "]]]]><![CDATA[>") + "]]>"


def write_chapters_json(
    episodes: list[dict[str, Any]],
    chapters_dir: pathlib.Path,
) -> int:
    """Write Podcasting 2.0 chapters JSON files (application/json+chapters)."""
    chapters_dir.mkdir(parents=True, exist_ok=True)
    written = 0
    for ep in episodes:
        chapters = ep.get("chapters") or []
        if not chapters:
            continue
        payload_chapters = []
        for ch in chapters:
            if not isinstance(ch, dict) or not ch.get("title"):
                continue
            entry: dict[str, Any] = {
                "startTime": chapter_start_seconds(ch),
                "title": ch["title"],
            }
            if ep.get("cover"):
                entry["img"] = ep["cover"]
            if ch.get("summary"):
                entry["summary"] = ch["summary"]
            payload_chapters.append(entry)
        if not payload_chapters:
            continue
        data = {
            "version": "1.2.0",
            "chapters": payload_chapters,
        }
        out_path = chapters_dir / f"{episode_slug(ep)}.json"
        out_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        written += 1
    return written


def render_rss(
    meta: dict[str, Any],
    episodes: list[dict[str, Any]],
    feed_url: str = "",
    chapters_base: str = "",
) -> str:
    generated_dt = parse_iso_datetime(meta.get("generated_at"))
    last_build = email.utils.format_datetime(generated_dt)
    channel_image = next((ep["cover"] for ep in episodes if ep.get("cover")), "")
    channel_title = "声湃 · 每日发现"
    channel_link = "https://wav.pub/#discover"
    channel_desc = (
        "聚合声湃（wav.pub）每日发现的值得听的中文播客单集。"
        "音频直连官方地址播放，详情与更多节目请访问声湃官网。"
    )

    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<rss version="2.0"',
        '  xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"',
        '  xmlns:atom="http://www.w3.org/2005/Atom"',
        '  xmlns:content="http://purl.org/rss/1.0/modules/content/"',
        '  xmlns:psc="http://podlove.org/simple-chapters"',
        '  xmlns:podcast="https://podcastindex.org/namespace/1.0">',
        "  <channel>",
        f"    <title>{xml_utils.escape(channel_title)}</title>",
        f"    <link>{xml_utils.escape(channel_link)}</link>",
        f"    <description>{xml_utils.escape(channel_desc)}</description>",
        "    <language>zh-CN</language>",
        f"    <lastBuildDate>{xml_utils.escape(last_build)}</lastBuildDate>",
        "    <generator>wavpub-discover-rss</generator>",
        "    <itunes:author>声湃 WavPub (非官方聚合)</itunes:author>",
        f"    <itunes:summary>{xml_utils.escape(channel_desc)}</itunes:summary>",
        "    <itunes:explicit>false</itunes:explicit>",
        '    <itunes:category text="Technology"/>',
    ]
    if feed_url:
        lines.append(
            f'    <atom:link href="{xml_utils.escape(feed_url, {chr(34): "&quot;"})}" rel="self" type="application/rss+xml"/>'
        )
    if channel_image:
        esc_img = xml_utils.escape(channel_image, {'"': "&quot;"})
        lines.append(f'    <itunes:image href="{esc_img}"/>')
        lines.append("    <image>")
        lines.append(f"      <url>{xml_utils.escape(channel_image)}</url>")
        lines.append(f"      <title>{xml_utils.escape(channel_title)}</title>")
        lines.append(f"      <link>{xml_utils.escape(channel_link)}</link>")
        lines.append("    </image>")

    for ep in episodes:
        item_title = (
            f"{ep['title']} — {ep['podcast_title']}"
            if ep.get("podcast_title")
            else ep["title"]
        )
        pub_dt = parse_iso_datetime(ep.get("discovered_at") or ep.get("pub_date_orig"))
        pub_rfc822 = email.utils.format_datetime(pub_dt)
        desc_html = build_item_html(ep)
        summary = build_plain_summary(ep)
        dur_str = format_duration(ep.get("duration_sec"))

        lines.append("    <item>")
        lines.append(f"      <title>{xml_utils.escape(item_title)}</title>")
        lines.append(f"      <link>{xml_utils.escape(ep['url'])}</link>")
        lines.append(f'      <guid isPermaLink="true">{xml_utils.escape(ep["url"])}</guid>')
        lines.append(f"      <pubDate>{xml_utils.escape(pub_rfc822)}</pubDate>")
        lines.append(f"      <description>{wrap_cdata(desc_html)}</description>")
        lines.append(f"      <content:encoded>{wrap_cdata(desc_html)}</content:encoded>")
        if ep.get("podcast_title"):
            lines.append(f"      <itunes:author>{xml_utils.escape(ep['podcast_title'])}</itunes:author>")
        if summary:
            lines.append(f"      <itunes:summary>{xml_utils.escape(summary)}</itunes:summary>")
        if ep.get("category"):
            lines.append(f"      <category>{xml_utils.escape(ep['category'])}</category>")
        if ep.get("cover"):
            esc_cover = xml_utils.escape(ep["cover"], {'"': "&quot;"})
            lines.append(f'      <itunes:image href="{esc_cover}"/>')
        if dur_str:
            lines.append(f"      <itunes:duration>{xml_utils.escape(dur_str)}</itunes:duration>")
        chapters = ep.get("chapters") or []
        if chapters:
            lines.append('      <psc:chapters xmlns:psc="http://podlove.org/simple-chapters" version="1.2">')
            for ch in chapters:
                if not isinstance(ch, dict) or not ch.get("title"):
                    continue
                start = chapter_start_seconds(ch)
                h, rem = divmod(start, 3600)
                mi, s = divmod(rem, 60)
                start_str = f"{h:02d}:{mi:02d}:{s:02d}.000"
                title_esc = xml_utils.escape(ch["title"], {'"': "&quot;"})
                lines.append(f'        <psc:chapter start="{start_str}" title="{title_esc}" />')
            lines.append("      </psc:chapters>")
            if chapters_base:
                ch_url = xml_utils.escape(f"{chapters_base}{episode_slug(ep)}.json", {'"': "&quot;"})
                lines.append(
                    f'      <podcast:chapters url="{ch_url}" type="application/json+chapters"/>'
                )
        if ep.get("audio_url"):
            esc_audio = xml_utils.escape(ep["audio_url"], {'"': "&quot;"})
            audio_type = xml_utils.escape(ep.get("audio_type") or "audio/mp4", {'"': "&quot;"})
            lines.append(f'      <enclosure url="{esc_audio}" length="0" type="{audio_type}"/>')
        lines.append("    </item>")

    lines.extend(["  </channel>", "</rss>", ""])
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate RSS feed for wav.pub/#discover")
    parser.add_argument("--input-html", type=pathlib.Path, help="Read HTML from local file instead of fetching")
    parser.add_argument("--output", "-o", type=pathlib.Path, default=pathlib.Path("feed.xml"), help="Output RSS XML path")
    parser.add_argument("--history", type=pathlib.Path, help="Optional JSON history file to accumulate daily discoveries")
    parser.add_argument("--max-items", type=int, default=MAX_HISTORY_ITEMS, help="Max episodes kept in feed")
    parser.add_argument("--feed-url", default="", help="Public self URL for atom:link")
    parser.add_argument("--no-shownotes", action="store_true", help="Skip fetching per-episode original shownotes")
    args = parser.parse_args()

    page_html = (
        args.input_html.read_text(encoding="utf-8")
        if args.input_html
        else fetch_html(SITE_URL)
    )
    meta, new_items = extract_discover(page_html)
    if not new_items:
        print("[error] No discover episodes found in wav.pub HTML.", file=sys.stderr)
        return 1

    if args.history:
        history = load_history(args.history)
        episodes = merge_episodes(new_items, history, max_items=args.max_items)
    else:
        episodes = new_items[: args.max_items]

    fetched_notes = 0
    if not args.no_shownotes and not args.input_html:
        fetched_notes = enrich_with_shownotes(episodes)

    if args.history:
        args.history.parent.mkdir(parents=True, exist_ok=True)
        args.history.write_text(json.dumps(episodes, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    chapters_base = ""
    if args.feed_url:
        chapters_base = args.feed_url.rsplit("/", 1)[0] + "/chapters/"
        write_chapters_json(episodes, args.output.parent / "chapters")

    rss_xml = render_rss(meta, episodes, feed_url=args.feed_url, chapters_base=chapters_base)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(rss_xml, encoding="utf-8")
    print(
        f"Generated {args.output} with {len(episodes)} episodes "
        f"(fresh batch: {len(new_items)}, shownotes fetched: {fetched_notes}, batch time: {meta.get('generated_at')})."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
