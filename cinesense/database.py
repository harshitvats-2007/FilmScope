"""SQLite persistence layer for taste profile, watch history, cloud movie cache, and scene queries."""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from .config import DB_PATH, ensure_directories

DEFAULT_TASTE = {
    "favorite_genres": ["Thriller", "Drama", "Mystery", "Comedy"],
    "preferred_vibes": ["Suspenseful", "Feel-Good", "Mind-Bending"],
    "preferred_pacing": "Any",
    "preferred_languages": ["Hindi", "Tamil", "Telugu", "Malayalam", "English"],
    "min_rating": 7.0,
    "era_preference": "Any",
    "disliked_genres": [],
    "bio_notes": "",
}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Database:
    """SQLite helper for FilmScope."""

    def __init__(self, db_path: Path = DB_PATH) -> None:
        self.db_path = Path(db_path)
        if str(self.db_path) != ":memory:":
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
        else:
            ensure_directories()
        self._init_schema()

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self.connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS user_taste (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    taste_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS watch_history (
                    movie_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    year INTEGER,
                    genres_json TEXT NOT NULL,
                    vibes_json TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'watched',
                    reaction TEXT NOT NULL DEFAULT 'liked',
                    user_rating REAL,
                    poster_url TEXT,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS movie_cache (
                    cache_key TEXT PRIMARY KEY,
                    payload_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS cloud_movies (
                    movie_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    year INTEGER,
                    language TEXT,
                    genres_json TEXT NOT NULL,
                    vibes_json TEXT NOT NULL,
                    overview TEXT NOT NULL,
                    poster_url TEXT,
                    rating REAL,
                    payload_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS scene_queries (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    query_text TEXT NOT NULL,
                    has_image INTEGER NOT NULL DEFAULT 0,
                    top_match TEXT,
                    response_json TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                """
            )
            existing = conn.execute("SELECT id FROM user_taste WHERE id = 1").fetchone()
            if not existing:
                conn.execute(
                    "INSERT INTO user_taste (id, taste_json, updated_at) VALUES (1, ?, ?)",
                    (json.dumps(DEFAULT_TASTE), _now_iso()),
                )

    def get_taste_profile(self) -> dict[str, Any]:
        with self.connect() as conn:
            row = conn.execute("SELECT taste_json, updated_at FROM user_taste WHERE id = 1").fetchone()
        if not row:
            return dict(DEFAULT_TASTE)
        data = json.loads(row["taste_json"])
        merged = dict(DEFAULT_TASTE)
        merged.update(data)
        merged["updated_at"] = row["updated_at"]
        return merged

    def save_taste_profile(self, profile: dict[str, Any]) -> dict[str, Any]:
        current = self.get_taste_profile()
        current.pop("updated_at", None)
        for key in DEFAULT_TASTE:
            if key in profile:
                current[key] = profile[key]
        now = _now_iso()
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO user_taste (id, taste_json, updated_at)
                VALUES (1, ?, ?)
                ON CONFLICT(id) DO UPDATE SET taste_json = excluded.taste_json, updated_at = excluded.updated_at
                """,
                (json.dumps(current), now),
            )
        current["updated_at"] = now
        return current

    def upsert_watch_item(
        self,
        *,
        movie_id: str,
        title: str,
        year: int | None = None,
        genres: list[str] | None = None,
        vibes: list[str] | None = None,
        status: str = "watched",
        reaction: str = "liked",
        user_rating: float | None = None,
        poster_url: str | None = None,
    ) -> dict[str, Any]:
        now = _now_iso()
        genres_list = genres or []
        vibes_list = vibes or []
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO watch_history (
                    movie_id, title, year, genres_json, vibes_json,
                    status, reaction, user_rating, poster_url, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(movie_id) DO UPDATE SET
                    title = excluded.title,
                    year = COALESCE(excluded.year, watch_history.year),
                    genres_json = CASE WHEN excluded.genres_json != '[]' THEN excluded.genres_json ELSE watch_history.genres_json END,
                    vibes_json = CASE WHEN excluded.vibes_json != '[]' THEN excluded.vibes_json ELSE watch_history.vibes_json END,
                    status = excluded.status,
                    reaction = excluded.reaction,
                    user_rating = COALESCE(excluded.user_rating, watch_history.user_rating),
                    poster_url = COALESCE(excluded.poster_url, watch_history.poster_url),
                    updated_at = excluded.updated_at
                """,
                (
                    movie_id,
                    title,
                    year,
                    json.dumps(genres_list),
                    json.dumps(vibes_list),
                    status,
                    reaction,
                    user_rating,
                    poster_url,
                    now,
                ),
            )
        return self.get_watch_item(movie_id) or {}

    def get_watch_item(self, movie_id: str) -> dict[str, Any] | None:
        with self.connect() as conn:
            row = conn.execute("SELECT * FROM watch_history WHERE movie_id = ?", (movie_id,)).fetchone()
        return self._row_to_watch_item(row) if row else None

    def list_watch_history(self) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute("SELECT * FROM watch_history ORDER BY updated_at DESC").fetchall()
        return [self._row_to_watch_item(r) for r in rows]

    def delete_watch_item(self, movie_id: str) -> bool:
        with self.connect() as conn:
            cur = conn.execute("DELETE FROM watch_history WHERE movie_id = ?", (movie_id,))
        return cur.rowcount > 0

    def get_cached_movie(self, cache_key: str) -> dict[str, Any] | None:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT payload_json, updated_at FROM movie_cache WHERE cache_key = ?",
                (cache_key.lower().strip(),),
            ).fetchone()
        if not row:
            return None
        payload = json.loads(row["payload_json"])
        payload["cached_at"] = row["updated_at"]
        return payload

    def set_cached_movie(self, cache_key: str, payload: dict[str, Any]) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO movie_cache (cache_key, payload_json, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(cache_key) DO UPDATE SET
                    payload_json = excluded.payload_json,
                    updated_at = excluded.updated_at
                """,
                (cache_key.lower().strip(), json.dumps(payload), _now_iso()),
            )

    def upsert_cloud_movies(self, movies: list[dict[str, Any]]) -> None:
        """Store internet-fetched movies in the local cloud cache so the pool keeps growing."""
        if not movies:
            return
        now = _now_iso()
        with self.connect() as conn:
            for m in movies:
                conn.execute(
                    """
                    INSERT INTO cloud_movies (
                        movie_id, title, year, language, genres_json, vibes_json,
                        overview, poster_url, rating, payload_json, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(movie_id) DO UPDATE SET
                        title = excluded.title,
                        year = COALESCE(excluded.year, cloud_movies.year),
                        language = COALESCE(excluded.language, cloud_movies.language),
                        genres_json = excluded.genres_json,
                        vibes_json = excluded.vibes_json,
                        overview = CASE WHEN length(excluded.overview) > 20 THEN excluded.overview ELSE cloud_movies.overview END,
                        poster_url = COALESCE(excluded.poster_url, cloud_movies.poster_url),
                        rating = COALESCE(excluded.rating, cloud_movies.rating),
                        payload_json = excluded.payload_json,
                        updated_at = excluded.updated_at
                    """,
                    (
                        m["id"],
                        m["title"],
                        m.get("year"),
                        m.get("language", "Hindi"),
                        json.dumps(m.get("genres", [])),
                        json.dumps(m.get("vibes", [])),
                        m.get("overview", ""),
                        m.get("poster_url"),
                        m.get("base_rating"),
                        json.dumps(m),
                        now,
                    ),
                )

    def list_cloud_movies(self, limit: int = 120) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT payload_json FROM cloud_movies ORDER BY updated_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [json.loads(r["payload_json"]) for r in rows]

    def count_cloud_movies(self) -> int:
        with self.connect() as conn:
            row = conn.execute("SELECT COUNT(*) AS c FROM cloud_movies").fetchone()
        return int(row["c"]) if row else 0

    def log_scene_query(
        self, query_text: str, has_image: bool, top_match: str | None, response_data: dict[str, Any]
    ) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO scene_queries (query_text, has_image, top_match, response_json, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (query_text, 1 if has_image else 0, top_match, json.dumps(response_data), _now_iso()),
            )

    @staticmethod
    def _row_to_watch_item(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "movie_id": row["movie_id"],
            "title": row["title"],
            "year": row["year"],
            "genres": json.loads(row["genres_json"]),
            "vibes": json.loads(row["vibes_json"]),
            "status": row["status"],
            "reaction": row["reaction"],
            "user_rating": row["user_rating"],
            "poster_url": row["poster_url"],
            "updated_at": row["updated_at"],
        }
