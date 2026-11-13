#!/usr/bin/env python3
"""Academic search across arXiv and Semantic Scholar. Stdlib only."""
from __future__ import annotations
import json, sys, time, urllib.parse, urllib.request, urllib.error
from typing import Any, Dict, List

ARXIV_API = "https://export.arxiv.org/api/query"
S2_API = "https://api.semanticscholar.org/graph/v1"
S2_FIELDS = "title,year,authors,venue,abstract,citationCount,influentialCitationCount,externalIds,url,openAccessPdf,tldr,fieldsOfStudy"
S2_MIN_INTERVAL = 1.5

_last_s2_request = 0.0

def s2_rate_limit():
    global _last_s2_request
    now = time.time()
    elapsed = now - _last_s2_request
    if elapsed < S2_MIN_INTERVAL:
        time.sleep(S2_MIN_INTERVAL - elapsed)
    _last_s2_request = time.time()

def die(msg: str):
    print(json.dumps({"error": msg}, ensure_ascii=False))
    sys.exit(1)

def parse_args(raw: str) -> Dict[str, Any]:
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        die("Invalid JSON payload")
    if not isinstance(data, dict):
        die("Invalid JSON payload")
    query = (data.get("query") or "").strip()
    if not query:
        die("query is required")
    count = max(1, min(20, int(data.get("count", 5) or 5)))
    backend = data.get("backend", "auto")
    backend = backend.strip().lower() if isinstance(backend, str) else "auto"
    if backend not in ("arxiv", "semantic", "auto"):
        backend = "auto"
    sort = data.get("sort", "relevance")
    if sort not in ("relevance", "date", "citations"):
        sort = "relevance"
    return {"query": query, "count": count, "backend": backend, "sort": sort}

def http_get(url: str, headers: dict = None) -> str:
    req = urllib.request.Request(url, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        if e.code == 429:
            die("Semantic Scholar rate limit (429). Retry in a few seconds or use backend=arxiv.")
        body = e.read().decode("utf-8", errors="replace")
        die(f"HTTP {e.code}: {body[:200]}")
    except Exception as e:
        die(f"Request failed: {e}")

def search_arxiv(query: str, count: int, sort: str) -> List[Dict]:
    import xml.etree.ElementTree as ET
    sort_map = {"relevance": ("relevance", "descending"), "date": ("submittedDate", "descending"), "citations": ("relevance", "descending")}
    sortBy, sortOrder = sort_map.get(sort, ("relevance", "descending"))
    params = urllib.parse.urlencode({
        "search_query": f"all:{query}", "start": 0, "max_results": count,
        "sortBy": sortBy, "sortOrder": sortOrder,
    })
    xml_text = http_get(f"{ARXIV_API}?{params}")
    root = ET.fromstring(xml_text)
    ns = {"atom": "http://www.w3.org/2005/Atom", "arxiv": "http://arxiv.org/schemas/atom"}
    results = []
    for entry in root.findall("atom:entry", ns):
        title = (entry.findtext("atom:title", "", ns) or "").strip().replace("\n", " ")
        summary = (entry.findtext("atom:summary", "", ns) or "").strip().replace("\n", " ")
        arxiv_id = (entry.findtext("atom:id", "", ns) or "").rsplit("/", 1)[-1]
        authors = [a.findtext("atom:name", "", ns) for a in entry.findall("atom:author", ns)]
        published = entry.findtext("atom:published", "", ns) or ""
        year = int(published[:4]) if len(published) >= 4 and published[:4].isdigit() else 0
        # Extract arxiv-specific fields
        primary_cat = entry.find("arxiv:primary_category", ns)
        category = primary_cat.get("term", "") if primary_cat is not None else ""
        comment = entry.findtext("arxiv:comment", "", ns) or ""
        doi = entry.findtext("arxiv:doi", "", ns) or ""
        pdf_url = ""
        for link in entry.findall("atom:link", ns):
            if link.get("type") == "application/pdf":
                pdf_url = link.get("href", "")
                break
        results.append({
            "title": title, "authors": authors, "year": year,
            "abstract": summary[:300], "url": f"https://arxiv.org/abs/{arxiv_id}",
            "source": "arxiv", "arxiv_id": arxiv_id,
            "citation_count": 0, "influential_citation_count": 0,
            "venue": "", "category": category, "comment": comment[:200],
            "doi": doi, "pdf_url": pdf_url, "tldr": "",
        })
    return results

def search_s2(query: str, count: int) -> List[Dict]:
    s2_rate_limit()
    params = urllib.parse.urlencode({
        "query": query, "limit": min(count, 20), "fields": S2_FIELDS,
    })
    text = http_get(f"{S2_API}/paper/search?{params}")
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        die("Semantic Scholar returned non-JSON response")
    papers = data.get("data") or []
    results = []
    for p in papers:
        ext_ids = p.get("externalIds") or {}
        tldr_obj = p.get("tldr")
        tldr_text = tldr_obj.get("text", "") if isinstance(tldr_obj, dict) else ""
        pdf_obj = p.get("openAccessPdf")
        pdf_url = pdf_obj.get("url", "") if isinstance(pdf_obj, dict) else ""
        results.append({
            "title": p.get("title") or "", "authors": [a.get("name", "") for a in (p.get("authors") or [])],
            "year": p.get("year") or 0, "abstract": (p.get("abstract") or "")[:300],
            "url": p.get("url") or "", "source": "semantic",
            "arxiv_id": ext_ids.get("ArXiv", ""), "doi": ext_ids.get("DOI", ""),
            "citation_count": p.get("citationCount") or 0,
            "influential_citation_count": p.get("influentialCitationCount") or 0,
            "venue": p.get("venue") or "", "fields_of_study": p.get("fieldsOfStudy") or [],
            "tldr": tldr_text, "pdf_url": pdf_url, "category": "", "comment": "",
        })
    return results

def enrich_with_s2(papers: List[Dict]) -> List[Dict]:
    for p in papers:
        if p.get("arxiv_id"):
            s2_rate_limit()
            try:
                params = urllib.parse.urlencode({"fields": S2_FIELDS})
                text = http_get(f"{S2_API}/paper/ArXiv:{p['arxiv_id']}?{params}")
                data = json.loads(text)
                p["citation_count"] = data.get("citationCount") or 0
                p["influential_citation_count"] = data.get("influentialCitationCount") or 0
                p["venue"] = data.get("venue") or ""
                tldr_obj = data.get("tldr")
                if isinstance(tldr_obj, dict):
                    p["tldr"] = tldr_obj.get("text", "")
                pdf_obj = data.get("openAccessPdf")
                if isinstance(pdf_obj, dict):
                    p["pdf_url"] = pdf_obj.get("url", "")
                p["fields_of_study"] = data.get("fieldsOfStudy") or []
            except Exception:
                pass
    return papers

def main():
    if len(sys.argv) < 2:
        die('Usage: academic-search.py \'{"query":"...","count":5,"backend":"auto","sort":"relevance"}\'')
    params = parse_args(sys.argv[1])
    results = []
    if params["backend"] in ("arxiv", "auto"):
        results.extend(search_arxiv(params["query"], params["count"], params["sort"]))
    if params["backend"] in ("semantic", "auto"):
        results.extend(search_s2(params["query"], params["count"]))
    if params["backend"] == "auto" and results:
        results = enrich_with_s2(results)
    # Sort by citations if requested
    if params["sort"] == "citations":
        results.sort(key=lambda x: x.get("citation_count", 0), reverse=True)
    print(json.dumps(results, ensure_ascii=False, indent=2))

if __name__ == "__main__":
    main()
