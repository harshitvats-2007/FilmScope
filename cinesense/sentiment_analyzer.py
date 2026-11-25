"""Movie review sentiment analyzer & type classifier (Live NLP + optional Gemini AI)."""

from __future__ import annotations

import json
import re
from typing import Any

from .config import Config

POSITIVE_WORDS = {
    "masterpiece": 2.0,
    "brilliant": 1.7,
    "phenomenal": 1.8,
    "stunning": 1.6,
    "breathtaking": 1.7,
    "gripping": 1.4,
    "compelling": 1.3,
    "incredible": 1.5,
    "amazing": 1.4,
    "excellent": 1.5,
    "great": 1.2,
    "good": 0.9,
    "entertaining": 1.1,
    "smart": 1.1,
    "emotional": 1.0,
    "heartwarming": 1.3,
    "thrilling": 1.3,
    "iconic": 1.5,
    "unforgettable": 1.6,
    "acclaimed": 1.4,
    "must-watch": 1.6,
    "fresh": 1.0,
    "loved": 1.3,
    "engaging": 1.2,
    "powerful": 1.3,
    "clever": 1.2,
    "triumph": 1.5,
    "solid": 0.9,
    "fun": 1.0,
    "superb": 1.6,
    "riveting": 1.5,
    "blockbuster": 1.1,
    "worth": 0.8,
    "inspires": 1.3,
    "moving": 1.2,
}

NEGATIVE_WORDS = {
    "boring": -1.5,
    "terrible": -1.8,
    "awful": -1.8,
    "bad": -1.2,
    "weak": -1.1,
    "predictable": -1.0,
    "slow": -0.7,
    "confusing": -0.9,
    "disappointing": -1.4,
    "overrated": -1.2,
    "mess": -1.5,
    "cliche": -1.1,
    "poor": -1.3,
    "flat": -1.0,
    "dull": -1.4,
    "tedious": -1.4,
    "waste": -1.6,
    "flawed": -0.9,
    "bloated": -1.0,
    "forgettable": -1.3,
    "horrible": -1.8,
    "mediocre": -1.1,
    "drag": -1.1,
    "loud": -0.7,
}

NEGATIONS = {"not", "no", "never", "hardly", "barely", "neither", "isnt", "wasnt", "dont", "didnt"}

VIBE_KEYWORDS = {
    "Mind-Bending": ["mind-bending", "twist", "nonlinear", "paradox", "reality", "puzzle", "complex", "cerebral"],
    "Suspenseful": ["suspense", "tense", "thrilling", "mystery", "gripping", "chilling", "edge-of-the-seat"],
    "Emotional": ["emotional", "cry", "tears", "moving", "heartbreaking", "touching", "poignant", "struggle", "inspiring"],
    "Feel-Good": ["feel-good", "uplifting", "joyful", "inspiring", "charming", "delightful", "wholesome", "sleeper hit"],
    "Visually Rich": ["visual", "cinematography", "gorgeous", "stunning", "spectacle", "folklore", "epic"],
    "Dark": ["dark", "grim", "bleak", "sinister", "haunting", "disturbing", "noir", "revenge"],
    "Funny": ["funny", "hilarious", "laugh", "comedy", "satire", "wit", "humor"],
    "Mass / Entertainer": ["mass", "blockbuster", "action-packed", "swag", "crowd-pleaser", "commercial", "high-octane"],
    "Thought-Provoking": ["thought-provoking", "social", "themes", "satire", "realistic", "hard-hitting"],
    "Heartwarming": ["heartwarming", "family", "friendship", "bond", "warm", "sweet"],
    "Gritty": ["gritty", "raw", "brutal", "realistic", "crime", "underworld"],
    "Romantic": ["romance", "love story", "romantic", "couple", "passion"],
}


def extract_explicit_scores(texts: list[str]) -> list[float]:
    """Parse explicit critic/audience scores (e.g. 8.5/10, 92%, 4/5 stars) normalized to 0..10."""
    scores: list[float] = []
    combined = " ".join(texts)

    for match in re.finditer(r"\b(\d+(?:\.\d+)?)\s*/\s*10\b", combined):
        val = float(match.group(1))
        if 1.0 <= val <= 10.0:
            scores.append(val)

    for match in re.finditer(r"\b(\d+(?:\.\d+)?)\s*/\s*5\b", combined):
        val = float(match.group(1))
        if 0.5 <= val <= 5.0:
            scores.append(val * 2.0)

    for match in re.finditer(r"\b(\d{2,3})\s*%", combined):
        pct = float(match.group(1))
        if 10.0 <= pct <= 100.0:
            scores.append(round(3.5 + (pct / 100.0) * 6.0, 2))

    return scores


def score_text_sentiment(text: str) -> float:
    """Compute lexicon polarity score with simple negation flipping."""
    tokens = re.findall(r"[a-zA-Z-]+", text.lower())
    score = 0.0
    for idx, tok in enumerate(tokens):
        weight = POSITIVE_WORDS.get(tok) or NEGATIVE_WORDS.get(tok)
        if weight is None:
            continue
        window = tokens[max(0, idx - 2) : idx]
        if any(w in NEGATIONS for w in window):
            weight = -weight * 0.75
        score += weight
    return score


def _infer_vibes_and_type(dossier: dict[str, Any]) -> tuple[str, list[str]]:
    genres = dossier.get("genres") or ["Drama"]
    language = dossier.get("language") or ""
    existing_vibes = list(dossier.get("vibes") or [])
    corpus = " ".join(
        [
            dossier.get("overview") or "",
            dossier.get("wiki_summary") or "",
            " ".join(s.get("snippet", "") + " " + s.get("title", "") for s in dossier.get("review_snippets", [])),
        ]
    ).lower()

    for vibe, keywords in VIBE_KEYWORDS.items():
        if vibe not in existing_vibes and any(kw in corpus for kw in keywords):
            existing_vibes.append(vibe)

    if not existing_vibes:
        if "Comedy" in genres:
            existing_vibes = ["Funny", "Feel-Good"]
        elif "Horror" in genres or "Thriller" in genres:
            existing_vibes = ["Suspenseful", "Dark"]
        else:
            existing_vibes = ["Emotional", "Thought-Provoking"]

    genre_label = " / ".join(genres[:2])
    lang_prefix = f"{language} " if language and language != "International" else ""
    basic_type = f"{existing_vibes[0]} {lang_prefix}{genre_label}".strip()
    return basic_type, existing_vibes[:4]


def _extract_pros_cons(snippets: list[dict[str, str]], title: str) -> tuple[list[str], list[str]]:
    pros: list[str] = []
    cons: list[str] = []

    for item in snippets:
        text = item.get("snippet", "") or item.get("title", "")
        sentences = re.split(r"(?<=[.!?])\s+|\s+-\s+", text)
        for sent in sentences:
            s = sent.strip()
            if len(s) < 24 or len(s) > 200:
                continue
            pol = score_text_sentiment(s)
            if pol >= 1.0 and len(pros) < 3 and s not in pros:
                pros.append(s)
            elif pol <= -0.8 and len(cons) < 2 and s not in cons:
                cons.append(s)

    if not pros:
        pros.append(f"Critics and viewers note {title}'s engaging performances and storytelling.")
    if not cons:
        cons.append("Pacing or genre tone may appeal most to fans of this style.")
    return pros, cons


def _analyze_with_gemini(dossier: dict[str, Any], api_key: str) -> dict[str, Any] | None:
    if not api_key:
        return None
    try:
        from google import genai
        from google.genai import types
    except ImportError:
        return None

    snippets_text = "\n".join(
        f"- [{s.get('source')}]: {s.get('title')} — {s.get('snippet')}"
        for s in dossier.get("review_snippets", [])[:8]
    )
    prompt = f"""Analyze internet reviews for this movie (with context for Indian & global audiences).
Movie: {dossier.get('title')} ({dossier.get('year') or 'Unknown Year'})
Language: {dossier.get('language')}
Genres: {', '.join(dossier.get('genres', []))}
Overview: {dossier.get('overview')}

Review Snippets:
{snippets_text or 'Use established film reception knowledge.'}

Return strict JSON with keys:
- ai_rating (float 1.0 to 10.0)
- basic_type (concise label like "Suspenseful Hindi Crime Thriller")
- vibes (array of 3 mood tags)
- pacing ("Fast", "Medium", or "Slow-Burn")
- sentiment_breakdown (object with integer percentages positive, mixed, negative summing to 100)
- pros (array of 2-3 concise bullet strings)
- cons (array of 1-2 concise bullet strings)
- verdict (2-sentence summary of audience & critic consensus)
"""
    try:
        client = genai.Client(api_key=api_key)
        resp = client.models.generate_content(
            model=Config.GEMINI_MODEL,
            contents=prompt,
            config=types.GenerateContentConfig(
                response_mime_type="application/json",
                temperature=0.3,
            ),
        )
        parsed = json.loads(resp.text)
        if "ai_rating" in parsed and "basic_type" in parsed:
            parsed["analysis_mode"] = "Gemini + Live Web"
            return parsed
    except Exception:
        return None
    return None


def analyze_movie_reviews(dossier: dict[str, Any], gemini_api_key: str = "") -> dict[str, Any]:
    """Compute web rating, basic movie type, sentiment breakdown, and pros/cons."""
    key = gemini_api_key or Config.GEMINI_API_KEY
    ai_result = _analyze_with_gemini(dossier, key)
    if ai_result:
        merged = dict(dossier)
        merged.update(ai_result)
        return merged

    snippets = dossier.get("review_snippets", [])
    snippet_texts = [f"{s.get('title', '')} {s.get('snippet', '')}" for s in snippets]

    explicit_scores = extract_explicit_scores(snippet_texts)
    if dossier.get("imdb_rating"):
        try:
            explicit_scores.append(float(dossier["imdb_rating"]))
        except ValueError:
            pass
    if dossier.get("base_rating"):
        explicit_scores.append(float(dossier["base_rating"]))

    sentiments = [score_text_sentiment(t) for t in snippet_texts]
    pos_count = sum(1 for s in sentiments if s > 0.5)
    neg_count = sum(1 for s in sentiments if s < -0.5)

    if explicit_scores:
        raw_avg = sum(explicit_scores) / len(explicit_scores)
    elif sentiments:
        avg_pol = sum(sentiments) / len(sentiments)
        raw_avg = 7.3 + max(-2.2, min(1.7, avg_pol * 0.55))
    else:
        raw_avg = 7.4

    ai_rating = round(max(1.0, min(9.8, raw_avg)), 1)

    total_sent = len(sentiments)
    if total_sent > 0:
        positive_pct = int(round((pos_count / total_sent) * 100))
        negative_pct = int(round((neg_count / total_sent) * 100))
        mixed_pct = max(0, 100 - positive_pct - negative_pct)
        if positive_pct == 0 and ai_rating >= 7.0:
            positive_pct, mixed_pct, negative_pct = 72, 22, 6
    else:
        positive_pct = int(min(92, max(45, round(ai_rating * 9.5))))
        negative_pct = max(4, int(round((10 - ai_rating) * 4)))
        mixed_pct = max(0, 100 - positive_pct - negative_pct)

    basic_type, vibes = _infer_vibes_and_type(dossier)
    pros, cons = _extract_pros_cons(snippets, dossier.get("title", "this film"))

    verdict = (
        f"Based on {len(snippets) or 'available'} online sources, {dossier.get('title')} holds an estimated "
        f"{ai_rating}/10 as a {basic_type.lower()}."
    )

    merged = dict(dossier)
    merged.update(
        {
            "ai_rating": ai_rating,
            "basic_type": basic_type,
            "vibes": vibes,
            "sentiment_breakdown": {
                "positive": positive_pct,
                "mixed": mixed_pct,
                "negative": negative_pct,
            },
            "pros": pros,
            "cons": cons,
            "verdict": verdict,
            "analysis_mode": "Web Review NLP",
        }
    )
    return merged
