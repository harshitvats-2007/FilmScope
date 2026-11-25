"""FilmScope - Cloud-Backed Movie Review & Recommendation Web App."""

from __future__ import annotations

import uuid
from pathlib import Path
from typing import Any

from flask import Flask, jsonify, render_template, request, session
from werkzeug.utils import secure_filename

from cinesense.catalog import ALL_GENRES, ALL_LANGUAGES, ALL_VIBES
from cinesense.cloud_movies import fetch_and_cache_cloud_movies
from cinesense.config import UPLOAD_DIR, Config, ensure_directories
from cinesense.database import Database
from cinesense.recommender import HybridRecommender
from cinesense.scene_finder import SceneFinder
from cinesense.sentiment_analyzer import analyze_movie_reviews
from cinesense.web_crawler import (
    fetch_latest_releases,
    fetch_where_to_watch,
    gather_movie_web_context,
    search_imdb_suggestions,
)

ALLOWED_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}


def create_app(db_path: Path | None = None, *, enable_live_cloud: bool = True) -> Flask:
    """Application factory for FilmScope."""
    ensure_directories()
    app = Flask(__name__)
    app.config["SECRET_KEY"] = Config.SECRET_KEY
    app.config["MAX_CONTENT_LENGTH"] = Config.MAX_UPLOAD_MB * 1024 * 1024

    db = Database(db_path=db_path) if db_path else Database()
    recommender = HybridRecommender()
    scene_finder = SceneFinder()

    def _active_keys() -> tuple[str, str]:
        gemini_key = session.get("gemini_api_key") or Config.GEMINI_API_KEY
        omdb_key = session.get("omdb_api_key") or Config.OMDB_API_KEY
        return str(gemini_key), str(omdb_key)

    def _ai_status() -> dict[str, Any]:
        gemini_key, omdb_key = _active_keys()
        return {
            "gemini_enabled": bool(gemini_key),
            "omdb_enabled": bool(omdb_key),
            "mode_label": "Gemini + Live Web" if gemini_key else "Live Web + NLP",
        }

    def _get_movie_pool(
        taste: dict[str, Any], history: list[dict[str, Any]], mood: str = "", force_refresh: bool = False
    ) -> list[dict[str, Any]]:
        if enable_live_cloud:
            return fetch_and_cache_cloud_movies(
                db, taste, history, mood=mood, force_refresh=force_refresh
            )
        return db.list_cloud_movies(limit=120)

    @app.route("/")
    def index() -> str:
        return render_template("index.html")

    @app.route("/api/bootstrap", methods=["GET"])
    def api_bootstrap():
        taste = db.get_taste_profile()
        history = db.list_watch_history()
        pool = _get_movie_pool(taste, history)
        recs = recommender.recommend(taste, history, movies_pool=pool, limit=16, exclude_watched=True)
        dna = recommender.compute_taste_dna(taste, history)
        latest = fetch_latest_releases(limit=12) if enable_live_cloud else []
        return jsonify(
            {
                "genres": ALL_GENRES,
                "vibes": ALL_VIBES,
                "languages": ALL_LANGUAGES,
                "taste": taste,
                "watch_history": history,
                "taste_dna": dna,
                "recommendations": recs,
                "latest_releases": latest,
                "cloud_count": db.count_cloud_movies(),
                "ai_status": _ai_status(),
            }
        )

    @app.route("/api/latest-releases", methods=["GET"])
    def api_latest_releases():
        mode = (request.args.get("mode") or "all").strip()
        year_param = (request.args.get("year") or "all").strip()
        if year_param == "2026":
            y_min, y_max = 2026, 2026
        elif year_param == "2025":
            y_min, y_max = 2025, 2025
        else:
            y_min, y_max = 2025, 2026
        releases = fetch_latest_releases(year_min=y_min, year_max=y_max, mode=mode, limit=18)
        return jsonify({"releases": releases})

    @app.route("/api/search/suggest", methods=["GET"])
    def api_search_suggest():
        q = (request.args.get("q") or "").strip()
        if len(q) < 2:
            return jsonify({"suggestions": []})
        return jsonify({"suggestions": search_imdb_suggestions(q, limit=6)})

    @app.route("/api/where-to-watch", methods=["GET"])
    def api_where_to_watch():
        q = (request.args.get("q") or "").strip()
        year_raw = (request.args.get("year") or "").strip()
        year = int(year_raw) if year_raw.isdigit() else None
        if not q:
            return jsonify({"error": "Movie title is required."}), 400
        return jsonify({"title": q, "year": year, "where_to_watch": fetch_where_to_watch(q, year=year)})

    @app.route("/api/movie/analyze", methods=["GET"])
    def api_analyze_movie():
        query = (request.args.get("q") or "").strip()
        refresh = request.args.get("refresh", "0") == "1"
        if not query:
            return jsonify({"error": "Please enter a movie title to search."}), 400

        gemini_key, omdb_key = _active_keys()
        cache_key = f"{query.lower()}::{'ai' if gemini_key else 'nlp'}"
        if not refresh:
            cached = db.get_cached_movie(cache_key)
            if cached:
                cached["from_cache"] = True
                cached["history_state"] = db.get_watch_item(cached["movie_id"])
                return jsonify(cached)

        dossier = gather_movie_web_context(query, omdb_key=omdb_key)
        analyzed = analyze_movie_reviews(dossier, gemini_api_key=gemini_key)
        analyzed["from_cache"] = False
        db.set_cached_movie(cache_key, analyzed)

        # Also add searched movie to cloud discovery pool if it has a poster
        db.upsert_cloud_movies(
            [
                {
                    "id": analyzed["movie_id"],
                    "title": analyzed["title"],
                    "year": analyzed.get("year") or 2023,
                    "genres": analyzed.get("genres", ["Drama"]),
                    "vibes": analyzed.get("vibes", []),
                    "pacing": analyzed.get("pacing", "Medium"),
                    "language": analyzed.get("language", "Hindi"),
                    "director": analyzed.get("director"),
                    "cast": analyzed.get("cast", []),
                    "base_rating": analyzed.get("ai_rating", 7.5),
                    "poster_url": analyzed.get("poster_url"),
                    "wiki_url": analyzed.get("wiki_url"),
                    "overview": analyzed.get("overview", ""),
                    "source": "Searched Online",
                }
            ]
        )

        analyzed["history_state"] = db.get_watch_item(analyzed["movie_id"])
        return jsonify(analyzed)

    @app.route("/api/recommendations", methods=["GET"])
    def api_recommendations():
        mood = (request.args.get("mood") or "").strip()
        language = (request.args.get("language") or "").strip()
        refresh = request.args.get("refresh", "0") == "1"
        exclude_watched = request.args.get("exclude_watched", "true").lower() != "false"

        taste = db.get_taste_profile()
        history = db.list_watch_history()
        pool = _get_movie_pool(taste, history, mood=mood, force_refresh=refresh)
        recs = recommender.recommend(
            taste,
            history,
            movies_pool=pool,
            limit=16,
            mood_filter=mood,
            language_filter=language,
            exclude_watched=exclude_watched,
        )
        dna = recommender.compute_taste_dna(taste, history)
        return jsonify({"recommendations": recs, "taste_dna": dna, "cloud_count": db.count_cloud_movies()})

    @app.route("/api/taste", methods=["POST"])
    def api_save_taste():
        payload = request.get_json(silent=True) or {}
        updated = db.save_taste_profile(payload)
        history = db.list_watch_history()
        pool = _get_movie_pool(updated, history, force_refresh=True)
        recs = recommender.recommend(updated, history, movies_pool=pool, limit=16, exclude_watched=True)
        dna = recommender.compute_taste_dna(updated, history)
        return jsonify({"taste": updated, "recommendations": recs, "taste_dna": dna, "cloud_count": db.count_cloud_movies()})

    @app.route("/api/history", methods=["POST"])
    def api_upsert_history():
        payload = request.get_json(silent=True) or {}
        title = (payload.get("title") or "").strip()
        movie_id = (payload.get("movie_id") or "").strip()
        if not title and not movie_id:
            return jsonify({"error": "Movie title is required."}), 400

        if not movie_id:
            movie_id = title.lower().replace(" ", "-")

        item = db.upsert_watch_item(
            movie_id=movie_id,
            title=title or movie_id,
            year=payload.get("year"),
            genres=payload.get("genres") or ["Drama"],
            vibes=payload.get("vibes") or [],
            status=payload.get("status", "watched"),
            reaction=payload.get("reaction", "liked"),
            user_rating=payload.get("user_rating"),
            poster_url=payload.get("poster_url"),
        )
        taste = db.get_taste_profile()
        history = db.list_watch_history()
        pool = _get_movie_pool(taste, history)
        recs = recommender.recommend(taste, history, movies_pool=pool, limit=16, exclude_watched=True)
        dna = recommender.compute_taste_dna(taste, history)
        return jsonify({"item": item, "watch_history": history, "recommendations": recs, "taste_dna": dna})

    @app.route("/api/history/<movie_id>", methods=["DELETE"])
    def api_delete_history(movie_id: str):
        deleted = db.delete_watch_item(movie_id)
        taste = db.get_taste_profile()
        history = db.list_watch_history()
        pool = _get_movie_pool(taste, history)
        recs = recommender.recommend(taste, history, movies_pool=pool, limit=16, exclude_watched=True)
        dna = recommender.compute_taste_dna(taste, history)
        return jsonify({"deleted": deleted, "watch_history": history, "recommendations": recs, "taste_dna": dna})

    @app.route("/api/scene-chat", methods=["POST"])
    def api_scene_chat():
        description = ""
        saved_path: Path | None = None
        original_name = ""

        if request.content_type and "multipart/form-data" in request.content_type:
            description = (request.form.get("description") or "").strip()
            upload = request.files.get("image")
            if upload and upload.filename:
                original_name = secure_filename(upload.filename)
                ext = Path(original_name).suffix.lower()
                if ext not in ALLOWED_IMAGE_EXTS:
                    return jsonify({"error": "Unsupported image format. Use PNG, JPG, or WEBP."}), 400
                saved_path = UPLOAD_DIR / f"{uuid.uuid4().hex}{ext}"
                upload.save(saved_path)
        else:
            payload = request.get_json(silent=True) or {}
            description = (payload.get("description") or "").strip()

        if not description and not saved_path:
            return jsonify({"error": "Please describe a scene or upload a scene image."}), 400

        gemini_key, _ = _active_keys()
        try:
            result = scene_finder.find_movie(
                description=description,
                image_path=saved_path,
                original_filename=original_name,
                gemini_api_key=gemini_key,
            )
        finally:
            if saved_path and saved_path.exists():
                try:
                    saved_path.unlink()
                except OSError:
                    pass

        top_match = result["matches"][0]["title"] if result.get("matches") else None
        db.log_scene_query(description or "[Image Upload]", bool(saved_path), top_match, result)
        return jsonify(result)

    @app.route("/api/settings", methods=["POST"])
    def api_settings():
        payload = request.get_json(silent=True) or {}
        if "gemini_api_key" in payload:
            session["gemini_api_key"] = str(payload["gemini_api_key"]).strip()
        if "omdb_api_key" in payload:
            session["omdb_api_key"] = str(payload["omdb_api_key"]).strip()
        return jsonify({"ai_status": _ai_status()})

    return app


app = create_app()

if __name__ == "__main__":
    app.run(debug=True, host="0.0.0.0", port=Config.PORT)
