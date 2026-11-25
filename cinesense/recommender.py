"""Hybrid Recommendation Engine operating dynamically over any cloud/internet movie pool."""

from __future__ import annotations

from collections import Counter
from typing import Any

import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.metrics.pairwise import cosine_similarity

from .catalog import OFFLINE_FALLBACK_MOVIES


def _movie_document(movie: dict[str, Any]) -> str:
    parts = [
        movie.get("title", ""),
        " ".join(movie.get("genres", [])),
        " ".join(movie.get("vibes", [])),
        movie.get("pacing", ""),
        movie.get("language", ""),
        movie.get("director") or "",
        " ".join(movie.get("cast", [])),
        movie.get("overview", ""),
    ]
    return " ".join(parts)


class HybridRecommender:
    """Ranks any live-fetched pool of movies using taste profile + watch history + TF-IDF."""

    @staticmethod
    def _taste_query(taste: dict[str, Any]) -> str:
        tokens: list[str] = []
        for g in taste.get("favorite_genres", []):
            tokens.extend([g, g, g])
        for v in taste.get("preferred_vibes", []):
            tokens.extend([v, v, v])
        if taste.get("preferred_pacing") and taste["preferred_pacing"] != "Any":
            tokens.append(taste["preferred_pacing"])
        for lang in taste.get("preferred_languages", []):
            tokens.extend([lang, lang])
        if taste.get("bio_notes"):
            tokens.append(str(taste["bio_notes"]))
        return " ".join(tokens) if tokens else "Hindi Thriller Drama"

    def compute_taste_dna(self, taste: dict[str, Any], watch_history: list[dict[str, Any]]) -> dict[str, Any]:
        """Summarize user preferences across genres, vibes, and watch counts."""
        genre_weights: Counter[str] = Counter()
        vibe_weights: Counter[str] = Counter()

        for g in taste.get("favorite_genres", []):
            genre_weights[g] += 3
        for v in taste.get("preferred_vibes", []):
            vibe_weights[v] += 3

        watched_count = 0
        liked_count = 0
        watchlist_count = 0
        for item in watch_history:
            if item.get("status") == "watchlist":
                watchlist_count += 1
            else:
                watched_count += 1
            reaction = item.get("reaction", "liked")
            delta = 2 if reaction == "liked" else (-2 if reaction == "disliked" else 1)
            if reaction == "liked":
                liked_count += 1
            for g in item.get("genres", []):
                genre_weights[g] += delta
            for v in item.get("vibes", []):
                vibe_weights[v] += delta

        top_genres = [{"name": k, "score": max(1, v)} for k, v in genre_weights.most_common(6) if v > 0]
        top_vibes = [{"name": k, "score": max(1, v)} for k, v in vibe_weights.most_common(6) if v > 0]
        return {
            "top_genres": top_genres,
            "top_vibes": top_vibes,
            "stats": {
                "watched": watched_count,
                "liked": liked_count,
                "watchlist": watchlist_count,
            },
        }

    def recommend(
        self,
        taste: dict[str, Any],
        watch_history: list[dict[str, Any]],
        *,
        movies_pool: list[dict[str, Any]] | None = None,
        limit: int = 16,
        mood_filter: str = "",
        language_filter: str = "",
        exclude_watched: bool = True,
    ) -> list[dict[str, Any]]:
        """Rank a dynamic pool of cloud-fetched movies for the user."""
        pool = movies_pool or OFFLINE_FALLBACK_MOVIES
        if not pool:
            return []

        vectorizer = TfidfVectorizer(stop_words="english", ngram_range=(1, 2))
        docs = [_movie_document(m) for m in pool]
        tfidf_matrix = vectorizer.fit_transform(docs)
        id_to_idx = {m["id"]: idx for idx, m in enumerate(pool)}

        history_by_id = {item["movie_id"]: item for item in watch_history}
        watched_ids = {item["movie_id"] for item in watch_history if item.get("status") == "watched"}
        watched_titles = {item["title"].lower() for item in watch_history if item.get("status") == "watched"}

        taste_vec = vectorizer.transform([self._taste_query(taste)])
        taste_sims = cosine_similarity(taste_vec, tfidf_matrix).flatten()

        liked_indices: list[int] = []
        disliked_indices: list[int] = []
        liked_genres: Counter[str] = Counter()
        liked_vibes: Counter[str] = Counter()
        liked_titles_by_idx: dict[int, str] = {}

        for item in watch_history:
            idx = id_to_idx.get(item["movie_id"])
            reaction = item.get("reaction", "liked")
            if reaction == "liked":
                for g in item.get("genres", []):
                    liked_genres[g] += 1
                for v in item.get("vibes", []):
                    liked_vibes[v] += 1
                if idx is not None:
                    liked_indices.append(idx)
                    liked_titles_by_idx[idx] = item["title"]
            elif reaction == "disliked" and idx is not None:
                disliked_indices.append(idx)

        history_sims = np.zeros(len(pool))
        best_match_title: list[str | None] = [None] * len(pool)
        if liked_indices:
            sim_matrix = cosine_similarity(tfidf_matrix[liked_indices], tfidf_matrix)
            history_sims = sim_matrix.mean(axis=0)
            best_pos = sim_matrix.argmax(axis=0)
            for movie_idx, pos in enumerate(best_pos):
                if sim_matrix[pos, movie_idx] > 0.08:
                    best_match_title[movie_idx] = liked_titles_by_idx[liked_indices[int(pos)]]

        dislike_penalty = np.zeros(len(pool))
        if disliked_indices:
            dis_matrix = cosine_similarity(tfidf_matrix[disliked_indices], tfidf_matrix)
            dislike_penalty = dis_matrix.max(axis=0)

        fav_genres = set(taste.get("favorite_genres", []))
        pref_vibes = set(taste.get("preferred_vibes", []))
        disliked_genres = set(taste.get("disliked_genres", []))
        pref_langs = set(taste.get("preferred_languages", []))
        pref_pacing = taste.get("preferred_pacing", "Any")
        min_rating = float(taste.get("min_rating", 0.0) or 0.0)
        era_pref = taste.get("era_preference", "Any")

        scored: list[dict[str, Any]] = []
        seen_titles: set[str] = set()
        for idx, movie in enumerate(pool):
            t_low = movie["title"].lower()
            if t_low in seen_titles:
                continue
            if exclude_watched and (movie["id"] in watched_ids or t_low in watched_titles):
                continue

            if mood_filter:
                m_low = mood_filter.lower()
                if m_low not in [v.lower() for v in movie.get("vibes", [])] and m_low not in [
                    g.lower() for g in movie.get("genres", [])
                ]:
                    continue

            if language_filter and movie.get("language", "").lower() != language_filter.lower():
                continue

            seen_titles.add(t_low)
            score = 0.0
            reasons: list[str] = []

            genre_hits = fav_genres.intersection(movie.get("genres", []))
            vibe_hits = pref_vibes.intersection(movie.get("vibes", []))
            if genre_hits:
                score += len(genre_hits) * 1.4
                reasons.append(", ".join(sorted(genre_hits)))
            if vibe_hits:
                score += len(vibe_hits) * 1.1
                reasons.append(", ".join(sorted(vibe_hits)[:2]))

            bad_hits = disliked_genres.intersection(movie.get("genres", []))
            if bad_hits:
                score -= len(bad_hits) * 2.5

            if pref_langs and movie.get("language") in pref_langs:
                score += 1.2
            if pref_pacing != "Any" and movie.get("pacing") == pref_pacing:
                score += 0.6

            year = int(movie.get("year") or 2018)
            if era_pref == "Modern (2015+)" and year >= 2015:
                score += 0.8
            elif era_pref == "2000s-2014" and 2000 <= year <= 2014:
                score += 0.8
            elif era_pref == "Classic (<2000)" and year < 2000:
                score += 0.8

            rating = float(movie.get("base_rating") or 7.4)
            if rating < min_rating:
                score -= (min_rating - rating) * 1.6
            else:
                score += (rating - 7.0) * 0.45

            if movie.get("poster_url"):
                score += 0.4

            score += float(taste_sims[idx]) * 4.5
            if liked_indices:
                score += float(history_sims[idx]) * 6.0
                if best_match_title[idx]:
                    reasons.append(f"Similar to {best_match_title[idx]}")
            else:
                hist_genre_hits = set(liked_genres.keys()).intersection(movie.get("genres", []))
                if hist_genre_hits:
                    score += len(hist_genre_hits) * 0.9

            if disliked_indices:
                score -= float(dislike_penalty[idx]) * 4.0

            if not reasons:
                reasons.append(f"{movie.get('language', 'Indian')} {movie['genres'][0]}")

            match_pct = int(max(55, min(98, round(60 + score * 4.5))))
            entry = dict(movie)
            entry["match_score"] = match_pct
            entry["reasons"] = reasons[:3]
            entry["history_state"] = history_by_id.get(movie["id"])
            entry["_sort_score"] = score
            scored.append(entry)

        scored.sort(key=lambda m: (m["_sort_score"], m.get("base_rating", 0)), reverse=True)
        for item in scored:
            item.pop("_sort_score", None)
        return scored[:limit]
