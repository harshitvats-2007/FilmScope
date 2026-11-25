"""Live internet movie search, poster resolver, and Indian/global review crawler."""

from __future__ import annotations

import html
import re
import xml.etree.ElementTree as ET
from typing import Any
from urllib.parse import quote

import requests

from .catalog import ALL_GENRES, ALL_LANGUAGES, OFFLINE_FALLBACK_MOVIES
from .config import Config

WIKI_HEADERS = {"User-Agent": "FilmScope/1.0 (College Project; https://localhost)"}
BROWSER_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
}


def _clean_html_text(raw: str) -> str:
    no_tags = re.sub(r"<[^>]+>", " ", html.unescape(raw or ""))
    return re.sub(r"\s+", " ", no_tags).strip()


def _slugify(title: str, year: int | None = None) -> str:
    base = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
    return f"{base}-{year}" if year else base


def search_imdb_suggestions(query: str, limit: int = 8) -> list[dict[str, Any]]:
    """Query IMDb's public autosuggest JSON for global & Indian movie matches."""
    clean = query.strip()
    if not clean:
        return []
    slug = quote(clean.lower().replace(" ", "_"))
    first_char = slug[0] if slug and slug[0].isalnum() else "x"
    url = f"https://v3.sg.media-imdb.com/suggestion/{first_char}/{slug}.json"
    try:
        resp = requests.get(url, headers=BROWSER_HEADERS, timeout=Config.REQUEST_TIMEOUT)
        if resp.status_code != 200:
            return []
        items = resp.json().get("d", [])
    except Exception:
        return []

    results: list[dict[str, Any]] = []
    for item in items:
        if item.get("qid") not in ("movie", "tvMovie", "short"):
            continue
        title = item.get("l")
        if not title:
            continue
        cast_str = item.get("s", "")
        results.append(
            {
                "imdb_id": item.get("id"),
                "title": title,
                "year": item.get("y"),
                "cast": [c.strip() for c in cast_str.split(",") if c.strip()],
                "rank": item.get("rank"),
            }
        )
        if len(results) >= limit:
            break
    return results


def fetch_wikipedia_film(title: str, year: int | None = None) -> dict[str, Any]:
    """Fetch film summary, poster URL (pilicense=any), genres, language & reception from Wikipedia."""
    search_query = f"{title} {year} film" if year else f"{title} film"
    try:
        resp = requests.get(
            "https://en.wikipedia.org/w/api.php",
            params={
                "action": "query",
                "generator": "search",
                "gsrsearch": search_query,
                "gsrlimit": 3,
                "prop": "pageimages|extracts|info",
                "pithumbsize": 500,
                "pilicense": "any",
                "inprop": "url",
                "explaintext": 1,
                "exchars": 2600,
                "format": "json",
            },
            headers=WIKI_HEADERS,
            timeout=Config.REQUEST_TIMEOUT,
        )
        if resp.status_code != 200:
            return {}
        pages = list((resp.json().get("query") or {}).get("pages", {}).values())
    except Exception:
        return {}

    if not pages:
        return {}

    pages.sort(key=lambda p: p.get("index", 99))
    chosen = pages[0]
    for p in pages:
        ext = (p.get("extract") or "").lower()
        t_low = (p.get("title") or "").lower()
        if "film" in t_low or "film" in ext[:200] or "directed by" in ext[:300]:
            chosen = p
            break

    extract = (chosen.get("extract") or "").strip()
    thumb = (chosen.get("thumbnail") or {}).get("source")
    if thumb and "?" in thumb:
        # Clean tracking query params so browser loads direct Wikimedia image cleanly
        thumb = thumb.split("?")[0]

    # Extract year, language, genres, and director heuristically from lead sentences
    lead = extract[:450]
    detected_year = year
    if not detected_year:
        ym = re.search(r"\b(19\d{2}|20[0-2]\d)\b", lead)
        if ym:
            detected_year = int(ym.group(1))

    detected_lang = "English"
    for lang in ALL_LANGUAGES:
        if re.search(rf"\b{re.escape(lang)}\b", lead, re.IGNORECASE):
            detected_lang = lang
            break

    detected_genres = [g for g in ALL_GENRES if re.search(rf"\b{re.escape(g)}\b", lead, re.IGNORECASE)]
    if not detected_genres:
        detected_genres = ["Drama"]

    director = None
    dm = re.search(r"directed (?:and written )?by ([A-Z][a-zA-Z\.\- ]{2,35}?)(?:,| and|\.| starring|\n)", lead)
    if dm:
        director = dm.group(1).strip()

    # Pull Reception/Critical response sentences if present in extract
    reception_snippets: list[dict[str, str]] = []
    rec_match = re.search(r"(?:Critical reception|Reception|Critical response|Box office)\s*=*\s*(.+)", extract, re.I | re.S)
    if rec_match:
        rec_text = rec_match.group(1).strip()[:500]
        if rec_text:
            reception_snippets.append(
                {
                    "title": f"Critical Reception — {chosen.get('title', title)}",
                    "snippet": rec_text,
                    "url": chosen.get("fullurl") or f"https://en.wikipedia.org/wiki/{quote(chosen.get('title', title))}",
                    "source": "Wikipedia Reception",
                }
            )

    overview = extract.split("\n")[0].strip()
    if len(overview) > 420:
        overview = overview[:417].rsplit(" ", 1)[0] + "..."

    clean_title = re.sub(r"\s*\([^)]*film[^)]*\)\s*$", "", chosen.get("title", title), flags=re.I).strip()

    return {
        "wiki_title": chosen.get("title"),
        "title": clean_title,
        "year": detected_year,
        "language": detected_lang,
        "genres": detected_genres[:3],
        "director": director,
        "overview": overview,
        "full_extract": extract,
        "poster_url": thumb,
        "wiki_url": chosen.get("fullurl"),
        "reception_snippets": reception_snippets,
    }


def fetch_google_news_india_reviews(title: str, year: int | None = None, max_items: int = 8) -> list[dict[str, str]]:
    """Fetch real Indian & global movie review headlines and excerpts from Google News India RSS."""
    q = f'"{title}" movie review' if not year else f'"{title}" {year} movie review'
    url = f"https://news.google.com/rss/search?q={quote(q)}&hl=en-IN&gl=IN&ceid=IN:en"
    try:
        resp = requests.get(url, headers=BROWSER_HEADERS, timeout=Config.REQUEST_TIMEOUT)
        if resp.status_code != 200:
            return []
        root = ET.fromstring(resp.text)
    except Exception:
        return []

    snippets: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in root.findall(".//item"):
        raw_title = item.findtext("title") or ""
        link = item.findtext("link") or ""
        desc = _clean_html_text(item.findtext("description") or "")
        source_el = item.find("source")
        source_name = (source_el.text if source_el is not None and source_el.text else "") or "News Review"

        if not raw_title or raw_title in seen:
            continue
        seen.add(raw_title)

        # Google News RSS description often repeats title + source; enrich cleanly
        snippet_text = desc if len(desc) > len(raw_title) + 15 else raw_title
        snippets.append(
            {
                "title": raw_title,
                "snippet": snippet_text,
                "url": link,
                "source": source_name,
            }
        )
        if len(snippets) >= max_items:
            break
    return snippets


def crawl_duckduckgo_reviews(title: str, max_results: int = 5) -> list[dict[str, str]]:
    """Supplemental live web review search via DuckDuckGo (gracefully optional)."""
    try:
        from ddgs import DDGS
    except ImportError:
        return []

    snippets: list[dict[str, str]] = []
    try:
        with DDGS() as ddgs:
            results = list(ddgs.text(f"{title} movie review rating", max_results=max_results))
            for item in results:
                url = item.get("href") or item.get("link") or ""
                body = (item.get("body") or item.get("snippet") or "").strip()
                heading = (item.get("title") or "").strip()
                if not body:
                    continue
                domain_match = re.search(r"https?://(?:www\.)?([^/]+)", url)
                snippets.append(
                    {
                        "title": heading,
                        "snippet": body,
                        "url": url,
                        "source": domain_match.group(1) if domain_match else "Web",
                    }
                )
    except Exception:
        return []
    return snippets


def fetch_omdb_details(title: str, api_key: str = "") -> dict[str, Any]:
    """Optional OMDb enrichment when user configures OMDB_API_KEY."""
    key = api_key or Config.OMDB_API_KEY
    if not key:
        return {}
    try:
        resp = requests.get(
            "https://www.omdbapi.com/",
            params={"t": title, "apikey": key, "plot": "short"},
            timeout=Config.REQUEST_TIMEOUT,
        )
        if resp.status_code != 200:
            return {}
        data = resp.json()
        if data.get("Response") != "True":
            return {}
    except Exception:
        return {}

    poster = data.get("Poster")
    if poster == "N/A":
        poster = None
    return {
        "title": data.get("Title"),
        "year": int(data["Year"][:4]) if str(data.get("Year", ""))[:4].isdigit() else None,
        "genres": [g.strip() for g in str(data.get("Genre", "")).split(",") if g.strip() and g != "N/A"],
        "director": data.get("Director") if data.get("Director") != "N/A" else None,
        "cast": [c.strip() for c in str(data.get("Actors", "")).split(",") if c.strip() and c != "N/A"],
        "overview": data.get("Plot") if data.get("Plot") != "N/A" else None,
        "poster_url": poster,
        "imdb_rating": data.get("imdbRating") if data.get("imdbRating") != "N/A" else None,
        "language": str(data.get("Language", "")).split(",")[0].strip() if data.get("Language") != "N/A" else None,
    }


JUSTWATCH_QUERY = """
query GetSearchTitles($country: Country!, $language: Language!, $first: Int!, $filter: TitleFilter) {
  popularTitles(country: $country, first: $first, filter: $filter) {
    edges {
      node {
        objectType
        content(country: $country, language: $language) {
          title
          originalReleaseYear
          fullPath
        }
        offers(country: $country, platform: WEB) {
          monetizationType
          retailPrice(language: $language)
          standardWebURL
          package {
            clearName
            shortName
          }
        }
      }
    }
  }
}
"""

MONETIZATION_LABELS = {
    "FLATRATE": "Stream",
    "ADS": "Free with Ads",
    "FREE": "Free",
    "RENT": "Rent",
    "BUY": "Buy",
    "CINEMA": "In Theatres",
}

INDIAN_OTT_NAMES = [
    ("Netflix", "https://www.netflix.com/in/"),
    ("Amazon Prime Video", "https://www.primevideo.com/"),
    ("Disney+ Hotstar", "https://www.hotstar.com/in"),
    ("JioHotstar", "https://www.hotstar.com/in"),
    ("JioCinema", "https://www.jiocinema.com/"),
    ("ZEE5", "https://www.zee5.com/"),
    ("SonyLIV", "https://www.sonyliv.com/"),
    ("Aha", "https://www.aha.video/"),
    ("Sun NXT", "https://www.sunnxt.com/"),
]


def fetch_where_to_watch(
    title: str, year: int | None = None, wiki_text: str = "", country: str = "IN"
) -> dict[str, Any]:
    """Fetch Indian OTT streaming/rent/buy/theatre availability via JustWatch GraphQL + Wikipedia fallback."""
    stream_offers: list[dict[str, Any]] = []
    rent_buy_offers: list[dict[str, Any]] = []
    theatre_offers: list[dict[str, Any]] = []
    justwatch_url: str | None = None

    try:
        resp = requests.post(
            "https://apis.justwatch.com/graphql",
            json={
                "query": JUSTWATCH_QUERY,
                "variables": {
                    "country": country,
                    "language": "en",
                    "first": 5,
                    "filter": {"searchQuery": title},
                },
            },
            headers={**BROWSER_HEADERS, "Content-Type": "application/json"},
            timeout=Config.REQUEST_TIMEOUT,
        )
        if resp.status_code == 200:
            edges = ((resp.json().get("data") or {}).get("popularTitles") or {}).get("edges") or []
            movie_nodes = [e["node"] for e in edges if (e.get("node") or {}).get("objectType") == "MOVIE"]
            chosen = None
            needle = title.lower().strip()
            for node in movie_nodes:
                c = node.get("content") or {}
                c_title = (c.get("title") or "").lower().strip()
                c_year = c.get("originalReleaseYear")
                if c_title == needle and (not year or not c_year or abs(int(c_year) - int(year)) <= 1):
                    chosen = node
                    break
            if not chosen and movie_nodes:
                chosen = movie_nodes[0]

            if chosen:
                content = chosen.get("content") or {}
                full_path = content.get("fullPath")
                if full_path:
                    justwatch_url = f"https://www.justwatch.com{full_path}"
                seen: set[tuple[str, str]] = set()
                for off in chosen.get("offers") or []:
                    pkg = off.get("package") or {}
                    provider = pkg.get("clearName")
                    mtype = off.get("monetizationType") or "FLATRATE"
                    if not provider or (provider, mtype) in seen:
                        continue
                    seen.add((provider, mtype))
                    entry = {
                        "provider": provider,
                        "type": MONETIZATION_LABELS.get(mtype, mtype.title()),
                        "price": off.get("retailPrice"),
                        "url": off.get("standardWebURL") or justwatch_url,
                    }
                    if mtype in ("FLATRATE", "ADS", "FREE"):
                        stream_offers.append(entry)
                    elif mtype == "CINEMA":
                        theatre_offers.append(entry)
                    elif mtype in ("RENT", "BUY"):
                        rent_buy_offers.append(entry)
    except Exception:
        pass

    # Fallback: check Wikipedia article text for OTT platform mentions if JustWatch returned none
    if not stream_offers and wiki_text:
        low_text = wiki_text.lower()
        for ott_name, ott_url in INDIAN_OTT_NAMES:
            if ott_name.lower() in low_text:
                stream_offers.append(
                    {
                        "provider": ott_name,
                        "type": "Mentioned on Wikipedia",
                        "price": None,
                        "url": ott_url,
                    }
                )

    return {
        "country": country,
        "stream": stream_offers[:6],
        "theatres": theatre_offers[:4],
        "rent_buy": rent_buy_offers[:6],
        "justwatch_url": justwatch_url or f"https://www.justwatch.com/in/search?q={quote(title)}",
    }


JUSTWATCH_LATEST_QUERY = """
query GetLatestReleases($country: Country!, $language: Language!, $first: Int!, $filter: TitleFilter) {
  popularTitles(country: $country, first: $first, sortBy: POPULAR, filter: $filter) {
    edges {
      node {
        objectType
        content(country: $country, language: $language) {
          title
          originalReleaseYear
          fullPath
          posterUrl(profile: S592, format: JPG)
          shortDescription
          genres { translation(language: $language) }
          scoring { imdbScore }
        }
        offers(country: $country, platform: WEB) {
          monetizationType
          package { clearName }
        }
      }
    }
  }
}
"""


def fetch_latest_releases(
    *, country: str = "IN", year_min: int = 2025, year_max: int = 2026, mode: str = "all", limit: int = 16
) -> list[dict[str, Any]]:
    """Fetch latest theatrical and OTT movie releases in India with posters and platforms."""
    title_filter: dict[str, Any] = {
        "objectTypes": ["MOVIE"],
        "releaseYear": {"min": year_min, "max": year_max},
    }
    if mode == "ott":
        title_filter["monetizationTypes"] = ["FLATRATE", "ADS", "FREE"]
    elif mode == "theatres":
        title_filter["monetizationTypes"] = ["CINEMA"]

    try:
        resp = requests.post(
            "https://apis.justwatch.com/graphql",
            json={
                "query": JUSTWATCH_LATEST_QUERY,
                "variables": {
                    "country": country,
                    "language": "en",
                    "first": min(30, limit + 6),
                    "filter": title_filter,
                },
            },
            headers={**BROWSER_HEADERS, "Content-Type": "application/json"},
            timeout=Config.REQUEST_TIMEOUT,
        )
        if resp.status_code != 200:
            return []
        edges = ((resp.json().get("data") or {}).get("popularTitles") or {}).get("edges") or []
    except Exception:
        return []

    releases: list[dict[str, Any]] = []
    for edge in edges:
        node = edge.get("node") or {}
        content = node.get("content") or {}
        title = (content.get("title") or "").strip()
        if not title:
            continue
        poster_path = content.get("posterUrl")
        poster_url = f"https://images.justwatch.com{poster_path}" if poster_path else None
        year = content.get("originalReleaseYear")
        genres = [g.get("translation") for g in (content.get("genres") or []) if g.get("translation")]
        imdb_score = (content.get("scoring") or {}).get("imdbScore")

        offers = node.get("offers") or []
        stream_names: list[str] = []
        in_theatres = False
        for off in offers:
            mtype = off.get("monetizationType")
            name = (off.get("package") or {}).get("clearName")
            if mtype == "CINEMA":
                in_theatres = True
            elif mtype in ("FLATRATE", "ADS", "FREE") and name and name not in stream_names:
                stream_names.append(name)

        status_label = "Streaming" if stream_names else ("In Theatres" if in_theatres else "New Release")
        releases.append(
            {
                "id": _slugify(title, year),
                "title": title,
                "year": year,
                "genres": genres[:3] or ["Drama"],
                "overview": content.get("shortDescription") or "",
                "poster_url": poster_url,
                "imdb_score": round(float(imdb_score), 1) if imdb_score else None,
                "status_label": status_label,
                "platforms": stream_names[:2],
                "in_theatres": in_theatres,
                "justwatch_url": f"https://www.justwatch.com{content.get('fullPath')}"
                if content.get("fullPath")
                else None,
            }
        )
        if len(releases) >= limit:
            break

    return releases


def gather_movie_web_context(query: str, omdb_key: str = "") -> dict[str, Any]:
    """Browse live internet sources (IMDb Suggest, Wikipedia, Google News India, DDG, OMDb) for any movie."""
    clean_query = query.strip()
    imdb_hits = search_imdb_suggestions(clean_query, limit=3)
    primary_imdb = imdb_hits[0] if imdb_hits else {}

    search_title = primary_imdb.get("title") or clean_query
    hint_year = primary_imdb.get("year")

    wiki = fetch_wikipedia_film(search_title, year=hint_year)
    omdb = fetch_omdb_details(search_title, api_key=omdb_key)
    news_reviews = fetch_google_news_india_reviews(search_title, year=hint_year, max_items=7)
    ddg_reviews = crawl_duckduckgo_reviews(search_title, max_results=4)
    where_to_watch = fetch_where_to_watch(
        search_title, year=hint_year or wiki.get("year"), wiki_text=wiki.get("full_extract") or ""
    )

    all_snippets: list[dict[str, str]] = []
    all_snippets.extend(wiki.get("reception_snippets", []))
    all_snippets.extend(news_reviews)
    all_snippets.extend(ddg_reviews)

    # Check offline fallback only if internet returned virtually nothing
    offline = None
    if not wiki and not primary_imdb:
        for m in OFFLINE_FALLBACK_MOVIES:
            if m["title"].lower() == clean_query.lower() or clean_query.lower() in m["title"].lower():
                offline = m
                break

    title = (
        omdb.get("title")
        or primary_imdb.get("title")
        or wiki.get("title")
        or (offline["title"] if offline else clean_query.title())
    )
    year = omdb.get("year") or hint_year or wiki.get("year") or (offline["year"] if offline else None)
    poster_url = omdb.get("poster_url") or wiki.get("poster_url") or (offline["poster_url"] if offline else None)
    genres = omdb.get("genres") or wiki.get("genres") or (offline["genres"] if offline else ["Drama"])
    language = omdb.get("language") or wiki.get("language") or (offline["language"] if offline else "Hindi")
    director = omdb.get("director") or wiki.get("director") or (offline["director"] if offline else None)
    cast = omdb.get("cast") or primary_imdb.get("cast") or (offline["cast"] if offline else [])
    overview = (
        omdb.get("overview")
        or wiki.get("overview")
        or (offline["overview"] if offline else f"Overview gathered from online reviews for {title}.")
    )

    sources_used = []
    if news_reviews:
        sources_used.append(f"Indian & Global Press ({len(news_reviews)})")
    if wiki:
        sources_used.append("Wikipedia")
    if primary_imdb:
        sources_used.append("IMDb Index")
    if ddg_reviews:
        sources_used.append(f"Web Search ({len(ddg_reviews)})")
    if omdb:
        sources_used.append("OMDb")

    return {
        "movie_id": _slugify(title, year),
        "title": title,
        "year": year,
        "genres": genres,
        "vibes": offline.get("vibes", []) if offline else [],
        "pacing": offline.get("pacing", "Medium") if offline else "Medium",
        "language": language,
        "director": director,
        "cast": cast,
        "imdb_id": primary_imdb.get("imdb_id"),
        "imdb_rating": omdb.get("imdb_rating"),
        "base_rating": offline.get("base_rating") if offline else None,
        "overview": overview,
        "wiki_summary": wiki.get("full_extract"),
        "wiki_url": wiki.get("wiki_url"),
        "poster_url": poster_url,
        "where_to_watch": where_to_watch,
        "review_snippets": all_snippets[:10],
        "sources_used": sources_used or ["Offline Fallback"],
    }
