"""Live internet/cloud movie discovery engine (no small local movie cap)."""

from __future__ import annotations

import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any

import requests

from .catalog import ALL_GENRES, ALL_LANGUAGES, OFFLINE_FALLBACK_MOVIES
from .config import Config
from .database import Database
from .sentiment_analyzer import VIBE_KEYWORDS

WIKI_HEADERS = {"User-Agent": "FilmScope/1.0 (College Project; https://localhost)"}


def _slugify(title: str, year: int | None = None) -> str:
    base = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
    return f"{base}-{year}" if year else base


def _is_film_page(title: str, extract: str) -> bool:
    t_low = title.lower()
    if t_low.startswith("list of ") or t_low.startswith("cinema of ") or "filmography" in t_low:
        return False
    lead = extract[:240].lower()
    if not lead:
        return False
    # Reject biographies of actors/directors/singers
    if re.search(r"\b(is an?|was an?)\b.{0,45}\b(actor|actress|singer|filmmaker|director|producer|politician|cricketer|writer)\b", lead):
        return False
    # Require clear film lead pattern ("is a 2023 Indian Hindi-language ... film" or "directed by")
    return bool(
        re.search(r"\b(is a|was a)\s+(?:19\d{2}|20[0-2]\d)\b.*\b(film|movie)\b", lead)
        or "film directed by" in lead
        or "film written" in lead
        or ("(film)" in t_low or "film)" in t_low)
    )


def _hydrate_wiki_search_batch(query: str, limit: int = 12) -> list[dict[str, Any]]:
    """Fetch up to `limit` real movies with posters & summaries in ONE Wikipedia API call."""
    try:
        resp = requests.get(
            "https://en.wikipedia.org/w/api.php",
            params={
                "action": "query",
                "generator": "search",
                "gsrsearch": query,
                "gsrlimit": limit,
                "prop": "pageimages|extracts|info",
                "pithumbsize": 420,
                "pilicense": "any",
                "inprop": "url",
                "exintro": 1,
                "explaintext": 1,
                "exchars": 650,
                "format": "json",
            },
            headers=WIKI_HEADERS,
            timeout=Config.REQUEST_TIMEOUT,
        )
        if resp.status_code != 200:
            return []
        pages = list((resp.json().get("query") or {}).get("pages", {}).values())
    except Exception:
        return []

    movies: list[dict[str, Any]] = []
    for p in pages:
        raw_title = p.get("title", "")
        extract = (p.get("extract") or "").strip()
        if not _is_film_page(raw_title, extract):
            continue

        thumb = (p.get("thumbnail") or {}).get("source")
        if not thumb:
            # Ensure cards always have real poster imagery
            continue
        if "?" in thumb:
            thumb = thumb.split("?")[0]

        lead = extract[:400]
        ym = re.search(r"\b(19\d{2}|20[0-2]\d)\b", lead)
        year = int(ym.group(1)) if ym else None

        language = "Hindi"
        for lang in ALL_LANGUAGES:
            if re.search(rf"\b{re.escape(lang)}\b", lead, re.IGNORECASE):
                language = lang
                break
        else:
            if "american" in lead.lower() or "british" in lead.lower() or "english-language" in lead.lower():
                language = "English"

        genres = [g for g in ALL_GENRES if re.search(rf"\b{re.escape(g)}\b", lead, re.IGNORECASE)]
        if not genres:
            genres = ["Drama"]

        low_extract = extract.lower()
        vibes = [
            vibe
            for vibe, kws in VIBE_KEYWORDS.items()
            if any(kw in low_extract for kw in kws)
        ]
        if not vibes:
            vibes = ["Suspenseful" if "Thriller" in genres or "Mystery" in genres else "Feel-Good" if "Comedy" in genres else "Emotional"]

        director = None
        dm = re.search(r"directed (?:and written )?by ([A-Z][a-zA-Z\.\- ]{2,35}?)(?:,| and|\.| starring|\n)", lead)
        if dm:
            director = dm.group(1).strip()

        clean_title = re.sub(r"\s*\([^)]*film[^)]*\)\s*$", "", raw_title, flags=re.I).strip()
        # Clean concise 2-sentence overview
        overview = extract.split("\n")[0].strip()
        if len(overview) > 320:
            overview = overview[:317].rsplit(" ", 1)[0] + "..."

        # Estimate reference score from critical acclaim signals in Wikipedia intro
        score = 7.4
        if any(w in low_extract for w in ("acclaim", "national film award", "filmfare", "blockbuster", "highest-grossing", "masterpiece", "cult")):
            score = 8.2
        elif any(w in low_extract for w in ("mixed reviews", "moderate")):
            score = 6.9

        movies.append(
            {
                "id": _slugify(clean_title, year),
                "title": clean_title,
                "year": year or 2023,
                "genres": genres[:3],
                "vibes": vibes[:3],
                "pacing": "Fast" if "Action" in genres or "Thriller" in genres else "Medium",
                "language": language,
                "director": director,
                "cast": [],
                "base_rating": score,
                "poster_url": thumb,
                "wiki_url": p.get("fullurl"),
                "overview": overview,
                "source": "Live Internet (Wikipedia)",
            }
        )
    return movies


def build_discovery_queries(taste: dict[str, Any], watch_history: list[dict[str, Any]], mood: str = "") -> list[str]:
    """Generate dynamic internet search queries from user taste, Indian cinema preferences & watch history."""
    langs = taste.get("preferred_languages") or ["Hindi", "Tamil", "Telugu", "Malayalam", "English"]
    genres = taste.get("favorite_genres") or ["Thriller", "Drama", "Comedy"]
    era = taste.get("era_preference", "Any")

    era_hint = ""
    if era == "Modern (2015+)":
        era_hint = "2022 2023 2024"
    elif era == "2000s-2014":
        era_hint = "2005 2010 2012"
    elif era == "Classic (<2000)":
        era_hint = "1990 1995 classic"

    queries: list[str] = []
    # Query per top preferred language + genre with acclaim keywords for recognizable hits
    for lang in langs[:3]:
        g = genres[len(queries) % len(genres)]
        if lang == "English":
            queries.append(f"highest grossing {g} film Academy Award {era_hint}".strip())
        elif lang in ("Tamil", "Telugu", "Malayalam", "Kannada"):
            queries.append(f"{lang} {g} film blockbuster critical acclaim {era_hint}".strip())
        else:
            queries.append(f"{lang} {g} film Filmfare critical acclaim {era_hint}".strip())

    if mood:
        queries.append(f"{langs[0]} {mood} film critical acclaim")

    # Add discovery based on user's liked movies
    liked = [h for h in watch_history if h.get("reaction") == "liked"]
    if liked:
        top_liked = liked[0]
        g_hint = " ".join(top_liked.get("genres", [])[:2])
        queries.append(f"{g_hint} film {langs[0]} box office".strip())

    if taste.get("bio_notes"):
        queries.append(f"{taste['bio_notes']} film")

    # Always include acclaimed Indian cinema hits across languages
    queries.append("National Film Award Best Feature Film Hindi Tamil Malayalam")
    return list(dict.fromkeys(queries))[:5]


def fetch_and_cache_cloud_movies(
    db: Database,
    taste: dict[str, Any],
    watch_history: list[dict[str, Any]],
    *,
    mood: str = "",
    force_refresh: bool = False,
) -> list[dict[str, Any]]:
    """Access live internet movie data and maintain a continuously growing cloud cache."""
    existing_count = db.count_cloud_movies()

    # Fetch live from internet if cache is small, mood/refresh requested, or to keep expanding library
    if force_refresh or existing_count < 24 or mood:
        queries = build_discovery_queries(taste, watch_history, mood=mood)
        discovered: list[dict[str, Any]] = []
        with ThreadPoolExecutor(max_workers=5) as pool:
            futures = [pool.submit(_hydrate_wiki_search_batch, q, 12) for q in queries]
            for fut in as_completed(futures):
                try:
                    discovered.extend(fut.result())
                except Exception:
                    pass

        if discovered:
            db.upsert_cloud_movies(discovered)

    pool_movies = db.list_cloud_movies(limit=120)
    if not pool_movies:
        # Offline emergency fallback
        db.upsert_cloud_movies(OFFLINE_FALLBACK_MOVIES)
        pool_movies = db.list_cloud_movies(limit=40)

    return pool_movies
