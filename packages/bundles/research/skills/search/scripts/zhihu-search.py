#!/usr/bin/env python3
"""Zhihu search skill script — 3 backends: zhihu_search, global_search, zhida.
Python stdlib only."""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, NoReturn
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

DEFAULT_BASE_URL = "https://developer.zhihu.com"
REQUEST_TIMEOUT_SECONDS = 15  # zhida SSE can take a while
DEFAULT_COUNT = 5
MAX_COUNT = 10
DEFAULT_SUMMARY_LENGTH = 200
MAX_SUMMARY_LENGTH = 2000


def die(message: str, *, body: Any | None = None) -> NoReturn:
    payload: Dict[str, Any] = {"error": message, "exit_code": 1}
    if body is not None:
        payload["body"] = body
    print(json.dumps(payload, ensure_ascii=False))
    raise SystemExit(1)


# --- Auth ---

def get_secret() -> str:
    # 1. Environment variable
    secret = os.getenv("ZHIHU_ACCESS_SECRET", "").strip()
    if secret:
        return secret

    # 2. .env file in skill directory
    env_path = Path(__file__).resolve().parent.parent / ".env"
    if env_path.exists():
        for line in env_path.read_text().splitlines():
            line = line.strip()
            if line.startswith("ZHIHU_ACCESS_SECRET="):
                val = line.split("=", 1)[1].strip()
                # Strip inline comments (unless quoted)
                if val and val[0] not in ('"', "'"):
                    val = val.split(" #", 1)[0].split("\t#", 1)[0].strip()
                else:
                    val = val.strip('"').strip("'")
                if val:
                    return val

    # 3. xbot config.json
    try:
        config_path = Path(os.path.expanduser("~/.xbot/config.json"))
        if config_path.exists():
            config = json.loads(config_path.read_text())
            secret = (
                config.get("agent", {})
                .get("experimental", {})
                .get("env", {})
                .get("ZHIHU_ACCESS_SECRET", "")
            )
            if secret:
                return secret.strip()
    except Exception:
        pass

    return ""


def get_endpoint(path: str) -> str:
    explicit = os.getenv("ZHIHU_ZHIHU_SEARCH_URL", "").strip()
    if explicit:
        return explicit
    base_url = os.getenv("ZHIHU_OPENAPI_BASE_URL", DEFAULT_BASE_URL).strip()
    return f"{base_url.rstrip('/')}/api/v1/content/{path}"


# --- Parsing ---

def parse_payload(raw: str) -> Dict[str, Any]:
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        die("Invalid JSON payload")
    if not isinstance(data, dict):
        die("Invalid JSON payload")
    return data


def parse_query(payload: Dict[str, Any]) -> str:
    query = payload.get("query") or payload.get("Query") or ""
    if not isinstance(query, str) or not query.strip():
        die("query is required")
    return query.strip()


def parse_count(payload: Dict[str, Any]) -> int:
    raw = payload.get("count", payload.get("Count", DEFAULT_COUNT))
    try:
        count = int(raw)
    except (TypeError, ValueError):
        count = DEFAULT_COUNT
    return max(1, min(MAX_COUNT, count))


def parse_offset(payload: Dict[str, Any]) -> int:
    raw = payload.get("offset", payload.get("Offset", 0))
    try:
        offset = int(raw)
    except (TypeError, ValueError):
        offset = 0
    return max(0, offset)


def parse_summary_length(payload: Dict[str, Any]) -> int:
    raw = payload.get("summary_length", DEFAULT_SUMMARY_LENGTH)
    try:
        length = int(raw)
    except (TypeError, ValueError):
        length = DEFAULT_SUMMARY_LENGTH
    return max(50, min(MAX_SUMMARY_LENGTH, length))


def truncate(text: str, max_len: int) -> str:
    if not isinstance(text, str):
        text = str(text) if text is not None else ""
    if len(text) <= max_len:
        return text
    return text[:max_len] + "..."


# --- Backends ---

def request_api(url: str, secret: str, timeout: int = REQUEST_TIMEOUT_SECONDS) -> str:
    """Plain HTTP GET, returns response body text."""
    req = Request(
        url=url,
        method="GET",
        headers={
            "Authorization": f"Bearer {secret}",
            "X-Request-Timestamp": str(int(time.time())),
        },
    )
    try:
        with urlopen(req, timeout=timeout) as resp:
            return resp.read().decode("utf-8", errors="replace")
    except HTTPError as err:
        body = err.read().decode("utf-8", errors="replace")
        if err.code == 401 or err.code == 403:
            die(f"HTTP {err.code} (auth failed — check ZHIHU_ACCESS_SECRET)", body=body[:500])
        elif err.code == 429:
            die("HTTP 429 (rate limited — please retry in a few seconds)")
        die(f"HTTP {err.code}", body=body[:500])
    except (URLError, TimeoutError):
        die("HTTP request failed (timeout or network error)")


def request_sse(url: str, secret: str, timeout: int = REQUEST_TIMEOUT_SECONDS) -> List[Dict]:
    """SSE stream reader — returns list of parsed JSON data objects."""
    req = Request(
        url=url,
        method="GET",
        headers={
            "Authorization": f"Bearer {secret}",
            "X-Request-Timestamp": str(int(time.time())),
            "Accept": "text/event-stream",
        },
    )
    events = []
    try:
        with urlopen(req, timeout=timeout) as resp:
            buffer = ""
            while True:
                chunk = resp.read(4096)
                if not chunk:
                    break
                buffer += chunk.decode("utf-8", errors="replace")
                while "\n" in buffer:
                    line, buffer = buffer.split("\n", 1)
                    line = line.strip()
                    if line.startswith("data:"):
                        data_str = line[5:].lstrip()  # strip optional space after colon
                        try:
                            events.append(json.loads(data_str))
                        except json.JSONDecodeError:
                            pass
            # Process any remaining data in buffer after stream closes
            if buffer.strip().startswith("data:"):
                data_str = buffer.strip()[5:].lstrip()
                try:
                    events.append(json.loads(data_str))
                except json.JSONDecodeError:
                    pass
    except HTTPError as err:
        body = err.read().decode("utf-8", errors="replace")
        if err.code == 401 or err.code == 403:
            die(f"HTTP {err.code} (auth failed — check ZHIHU_ACCESS_SECRET)", body=body[:500])
        die(f"HTTP {err.code}", body=body[:500])
    except (URLError, TimeoutError):
        die("HTTP request failed (timeout or network error)")
    return events


def search_zhihu(query: str, count: int, offset: int, summary_length: int, secret: str) -> Dict:
    """知乎站内搜索 — searches within Zhihu's own content."""
    params = urlencode({"Query": query, "Count": str(count), "Offset": str(offset)})
    url = f"{get_endpoint('zhihu_search')}?{params}"
    text = request_api(url, secret)
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        die("API returned non-JSON response", body=text[:500])
    data_obj = data.get("Data") or {}
    items_raw = data_obj.get("Items") or []
    items = []
    for item in items_raw:
        if not isinstance(item, dict):
            continue
        items.append({
            "title": item.get("Title") or "",
            "url": item.get("Url") or "",
            "author_name": item.get("AuthorName") or "",
            "summary": truncate(item.get("ContentText", ""), summary_length),
            "vote_up_count": item.get("VoteUpCount") or 0,
            "comment_count": item.get("CommentCount") or 0,
            "edit_time": item.get("EditTime") or 0,
        })
    return {
        "backend": "zhihu",
        "query": query,
        "count": len(items),
        "offset": offset,
        "has_more": len(items) >= count,
        "items": items,
    }


def search_global(query: str, count: int, offset: int, summary_length: int, secret: str) -> Dict:
    """全网搜索 — searches the entire web including non-Zhihu sources."""
    params = urlencode({"Query": query, "Count": str(count), "Offset": str(offset)})
    url = f"{get_endpoint('global_search')}?{params}"
    text = request_api(url, secret)
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        die("API returned non-JSON response", body=text[:500])
    data_obj = data.get("Data") or {}
    items_raw = data_obj.get("Items") or []
    items = []
    for item in items_raw:
        if not isinstance(item, dict):
            continue
        items.append({
            "title": item.get("Title") or "",
            "url": item.get("Url") or "",
            "author_name": item.get("AuthorName") or "",
            "summary": truncate(item.get("ContentText", ""), summary_length),
            "vote_up_count": item.get("VoteUpCount") or 0,
            "comment_count": item.get("CommentCount") or 0,
            "edit_time": item.get("EditTime") or 0,
        })
    return {
        "backend": "global",
        "query": query,
        "count": len(items),
        "offset": offset,
        "has_more": data_obj.get("HasMore") or False,
        "search_hash_id": data_obj.get("SearchHashId") or "",
        "items": items,
    }


def search_zhida(query: str, summary_length: int, secret: str) -> Dict:
    """知乎直答 — AI-generated answer with cited sources (SSE streaming)."""
    params = urlencode({"Query": query})
    url = f"{get_endpoint('zhida')}?{params}"
    events = request_sse(url, secret)

    answer_text = ""
    sources = []
    seen_doc_ids = set()

    for event in events:
        data = event.get("Data", {})
        if not isinstance(data, dict):
            continue

        # Collect AI message text (accumulates across events)
        msg = data.get("message", {})
        if isinstance(msg, dict) and msg.get("text"):
            answer_text = msg["text"]  # Each event has the full accumulated text so far

        # Collect reference sources from cards
        cards = data.get("cards") or []
        for card in cards:
            card_content = card.get("CardContent") or {}
            source = card_content.get("ZhidaRelevantSource") or {}
            if not source:
                continue
            doc_id = source.get("doc_id") or ""
            if not doc_id or doc_id not in seen_doc_ids:
                if doc_id:
                    seen_doc_ids.add(doc_id)
                sources.append({
                    "title": source.get("doc_title") or "",
                    "url": doc_id,  # doc_id is typically a URL on zhihu
                    "summary": truncate(source.get("doc_abstract", ""), summary_length),
                    "doc_type": source.get("doc_type") or 0,
                })

    return {
        "backend": "zhida",
        "query": query,
        "answer": answer_text,
        "source_count": len(sources),
        "sources": sources,
    }


# --- Main ---

def main() -> None:
    if len(sys.argv) >= 2 and sys.argv[1] in {"-h", "--help"}:
        print(
            "Usage:\n"
            "  python3 zhihu-search.py '{\"query\":\"关键词\",\"backend\":\"auto\",\"count\":5,\"offset\":0,\"summary_length\":200}'\n\n"
            "Backends:\n"
            "  zhihu  — 知乎站内搜索 (default)\n"
            "  global — 全网搜索 (includes non-Zhihu sources)\n"
            "  zhida  — 知乎直答 (AI answer with cited sources)\n"
            "  auto   — zhihu + global merged\n\n"
            "Parameters:\n"
            "  query           (required) search terms\n"
            "  backend         (optional, default: zhihu) zhihu|global|zhida|auto\n"
            "  count           (optional, default: 5, max: 10) results per page\n"
            "  offset          (optional, default: 0) pagination offset (zhihu/global only)\n"
            "  summary_length  (optional, default: 200, max: 2000) truncate summary\n\n"
            "Auth:\n"
            "  1. ZHIHU_ACCESS_SECRET env var\n"
            "  2. .env file in skill directory\n"
            "  3. ~/.xbot/config.json → agent.experimental.env\n"
        )
        return

    if len(sys.argv) < 2:
        die('Usage: zhihu-search.py \'{"query":"...","backend":"zhihu","count":5}\'\nRun with --help for details')

    payload = parse_payload(sys.argv[1])
    query = parse_query(payload)
    backend_raw = payload.get("backend", payload.get("Backend", "zhihu"))
    backend = (backend_raw if isinstance(backend_raw, str) else "zhihu").strip().lower()
    if backend not in ("zhihu", "global", "zhida", "auto"):
        backend = "zhihu"
    count = parse_count(payload)
    offset = parse_offset(payload)
    summary_length = parse_summary_length(payload)

    secret = get_secret()
    if not secret:
        die(
            "ZHIHU_ACCESS_SECRET not found.\n"
            "Setup: create a .env file in the skill directory with:\n"
            "  ZHIHU_ACCESS_SECRET=your_token_here\n"
            "Or set it in ~/.xbot/config.json under agent.experimental.env\n"
            "Get your token at: https://developer.zhihu.com/console"
        )

    if backend == "zhida":
        result = search_zhida(query, summary_length, secret)
    elif backend == "global":
        result = search_global(query, count, offset, summary_length, secret)
    elif backend == "auto":
        # Run zhihu + global, merge results
        zhihu_result = search_zhihu(query, count, offset, summary_length, secret)
        global_result = search_global(query, count, offset, summary_length, secret)
        merged_items = zhihu_result["items"] + global_result["items"]
        # Deduplicate by URL
        seen = set()
        deduped = []
        for item in merged_items:
            url = item.get("url", "")
            if url and url not in seen:
                seen.add(url)
                deduped.append(item)
            elif not url:
                deduped.append(item)
        result = {
            "backend": "auto",
            "query": query,
            "count": len(deduped),
            "offset": offset,
            "has_more": zhihu_result.get("has_more") or global_result.get("has_more"),
            "items": deduped,
        }
    else:
        # Default: zhihu
        result = search_zhihu(query, count, offset, summary_length, secret)

    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
