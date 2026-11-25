"""Scene Finder Chatbot: searches across the entire internet (Wikipedia plots + Web + Gemini Vision) + fetches posters."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import requests
from PIL import Image, ImageStat

from .cloud_movies import _is_film_page
from .config import Config
from .web_crawler import WIKI_HEADERS, fetch_wikipedia_film

STOPWORDS = {
    "the", "a", "an", "and", "or", "in", "on", "at", "of", "to", "for", "with",
    "is", "are", "was", "were", "where", "when", "movie", "film", "scene", "man",
    "woman", "boy", "girl", "two", "one", "into", "from", "about", "that", "this",
    "near", "blue", "while", "reunite", "around", "inside", "outside", "they", "their",
}


def analyze_image_mood(image_path: Path) -> dict[str, Any]:
    """Extract palette, brightness, and color tone from an uploaded scene frame."""
    with Image.open(image_path) as img:
        rgb = img.convert("RGB")
        width, height = rgb.size
        thumb = rgb.resize((64, 64))
        stat = ImageStat.Stat(thumb)
        r_mean, g_mean, b_mean = stat.mean
        brightness = (0.299 * r_mean + 0.587 * g_mean + 0.114 * b_mean) / 255.0

    if brightness < 0.30:
        mood = "dark-neon" if (b_mean > r_mean + 15 or g_mean > r_mean + 15) else "dark-gritty"
    elif r_mean > b_mean + 28 and g_mean > b_mean + 10:
        mood = "warm-golden"
    elif b_mean > r_mean + 20:
        mood = "cool-blue"
    elif brightness > 0.65:
        mood = "bright-pastel"
    else:
        mood = "vibrant"

    return {
        "dimensions": f"{width}x{height}",
        "avg_hex": f"#{int(r_mean):02x}{int(g_mean):02x}{int(b_mean):02x}",
        "brightness": round(brightness, 2),
        "color_mood": mood,
    }


def _wiki_query_pages(gsrsearch: str, limit: int) -> list[dict[str, Any]]:
    try:
        resp = requests.get(
            "https://en.wikipedia.org/w/api.php",
            params={
                "action": "query",
                "generator": "search",
                "gsrsearch": gsrsearch,
                "gsrlimit": limit,
                "prop": "pageimages|extracts",
                "pithumbsize": 400,
                "pilicense": "any",
                "exintro": 1,
                "explaintext": 1,
                "exchars": 450,
                "format": "json",
            },
            headers=WIKI_HEADERS,
            timeout=Config.REQUEST_TIMEOUT,
        )
        if resp.status_code != 200:
            return []
        return list((resp.json().get("query") or {}).get("pages", {}).values())
    except Exception:
        return []


def _search_wikipedia_scenes(description: str, limit: int = 5) -> list[dict[str, Any]]:
    """Search Wikipedia film articles live across all cinema online."""
    if not description.strip():
        return []
    tokens = [t for t in re.findall(r"[a-zA-Z0-9]+", description) if t.lower() not in STOPWORDS and len(t) > 2]
    # Prefer longer, more distinctive keywords (e.g. Ladakh, scooter, Panaji, pianist, dustbin)
    distinctive = sorted(dict.fromkeys(tokens), key=lambda w: (-len(w), tokens.index(w)))

    candidate_queries = []
    if len(tokens) <= 5:
        candidate_queries.append(" ".join(tokens) + " film")
    if distinctive:
        candidate_queries.append(" ".join(distinctive[:4]) + " film")
        candidate_queries.append(" ".join(distinctive[:3]) + " film")
    if len(distinctive) >= 2:
        candidate_queries.append(" ".join(distinctive[:2]) + " movie")

    pages: list[dict[str, Any]] = []
    for q in dict.fromkeys(candidate_queries):
        pages = _wiki_query_pages(q, limit + 4)
        # Filter to actual film pages
        film_pages = [p for p in pages if _is_film_page(p.get("title", ""), p.get("extract", ""))]
        if film_pages:
            pages = film_pages
            break
    else:
        pages = []

    pages.sort(key=lambda p: p.get("index", 99))
    matches: list[dict[str, Any]] = []
    for idx, p in enumerate(pages):
        raw_title = p.get("title", "")
        extract = (p.get("extract") or "").strip()
        clean_title = re.sub(r"\s*\([^)]*film[^)]*\)\s*$", "", raw_title, flags=re.I).strip()
        ym = re.search(r"\b(19\d{2}|20[0-2]\d)\b", extract[:250])
        year = int(ym.group(1)) if ym else None
        thumb = (p.get("thumbnail") or {}).get("source")
        if thumb and "?" in thumb:
            thumb = thumb.split("?")[0]

        conf = max(58, 92 - idx * 11)
        matches.append(
            {
                "title": clean_title,
                "year": year,
                "confidence": conf,
                "poster_url": thumb,
                "scene_explanation": extract[:260] + ("..." if len(extract) > 260 else ""),
            }
        )
        if len(matches) >= limit:
            break
    return matches


class SceneFinder:
    """Identifies movies online from text scene descriptions and/or uploaded screenshots."""

    def _gemini_identify(
        self, description: str, image_path: Path | None, api_key: str
    ) -> dict[str, Any] | None:
        if not api_key:
            return None
        try:
            from google import genai
            from google.genai import types
        except ImportError:
            return None

        contents: list[Any] = [
            (
                "Identify the movie(s) from this scene description and/or uploaded frame "
                "(include Indian and international cinema).\n"
                f"User description: {description or '(Analyze the uploaded scene image)'}\n\n"
                "Return strict JSON with keys:\n"
                "- assistant_reply (concise 2-sentence answer)\n"
                "- matches (array of 1 to 3 objects: title, year, confidence (0-100 int), scene_explanation)"
            )
        ]

        if image_path and image_path.exists():
            img_bytes = image_path.read_bytes()
            ext = image_path.suffix.lower()
            mime = "image/png" if ext == ".png" else "image/webp" if ext == ".webp" else "image/jpeg"
            contents.append(types.Part.from_bytes(data=img_bytes, mime_type=mime))

        try:
            client = genai.Client(api_key=api_key)
            resp = client.models.generate_content(
                model=Config.GEMINI_MODEL,
                contents=contents,
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                    temperature=0.25,
                ),
            )
            data = json.loads(resp.text)
            if data.get("matches"):
                # Hydrate real poster URLs for Gemini matches via Wikipedia
                for m in data["matches"]:
                    wiki = fetch_wikipedia_film(m.get("title", ""), year=m.get("year"))
                    if wiki.get("poster_url"):
                        m["poster_url"] = wiki["poster_url"]
                data["mode"] = "Gemini Multimodal + Web Posters"
                return data
        except Exception:
            return None
        return None

    def find_movie(
        self,
        description: str = "",
        image_path: Path | None = None,
        original_filename: str = "",
        gemini_api_key: str = "",
    ) -> dict[str, Any]:
        """Identify matching movies from scene text and/or uploaded image across internet sources."""
        clean_desc = description.strip()
        visual_info = analyze_image_mood(image_path) if (image_path and image_path.exists()) else None

        key = gemini_api_key or Config.GEMINI_API_KEY
        gemini_res = self._gemini_identify(clean_desc, image_path, key)
        if gemini_res:
            if visual_info:
                gemini_res["visual_analysis"] = visual_info
            return gemini_res

        query_text = clean_desc
        if original_filename and not query_text:
            stem = re.sub(r"[_\-\.]+", " ", Path(original_filename).stem)
            if len(stem) > 3 and not stem.lower().startswith(("img", "screenshot", "dsc", "photo")):
                query_text = stem

        matches = _search_wikipedia_scenes(query_text, limit=3) if query_text else []

        if not clean_desc and visual_info and not matches:
            reply = (
                f"Uploaded frame analyzed ({visual_info['dimensions']}, tone {visual_info['avg_hex']} / "
                f"{visual_info['color_mood']}). For exact frame recognition from an image alone, "
                f"add a 1-line scene hint or configure a free Gemini API key in Settings."
            )
            mode = "Image Tone Analyzer"
        elif matches:
            top = matches[0]
            yr = f" ({top['year']})" if top.get("year") else ""
            reply = f"Top match from online film plots: {top['title']}{yr} ({top['confidence']}% confidence)."
            mode = "Live Internet Plot Search"
        else:
            reply = "Could not pinpoint the movie from that clue yet. Try adding a character, location, or dialogue detail."
            mode = "Live Internet Plot Search"

        return {
            "assistant_reply": reply,
            "matches": matches,
            "visual_analysis": visual_info,
            "mode": mode,
        }
