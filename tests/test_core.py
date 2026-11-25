"""Automated unit & API tests for FilmScope."""

from __future__ import annotations

import io
from pathlib import Path

from PIL import Image

from app import create_app
from cinesense.catalog import OFFLINE_FALLBACK_MOVIES
from cinesense.database import Database
from cinesense.recommender import HybridRecommender
from cinesense.scene_finder import SceneFinder, analyze_image_mood
from cinesense.sentiment_analyzer import (
    analyze_movie_reviews,
    extract_explicit_scores,
    score_text_sentiment,
)


def test_database_taste_history_and_cloud_cache(tmp_path: Path):
    db = Database(db_path=tmp_path / "test.db")
    taste = db.save_taste_profile(
        {
            "preferred_languages": ["Hindi", "Malayalam", "Tamil"],
            "favorite_genres": ["Thriller", "Mystery"],
            "min_rating": 7.8,
        }
    )
    assert taste["preferred_languages"] == ["Hindi", "Malayalam", "Tamil"]
    assert db.get_taste_profile()["min_rating"] == 7.8

    db.upsert_cloud_movies(OFFLINE_FALLBACK_MOVIES)
    assert db.count_cloud_movies() == len(OFFLINE_FALLBACK_MOVIES)

    db.upsert_watch_item(
        movie_id="drishyam-2015",
        title="Drishyam",
        year=2015,
        genres=["Thriller", "Crime"],
        vibes=["Suspenseful"],
        status="watched",
        reaction="liked",
    )
    history = db.list_watch_history()
    assert len(history) == 1
    assert history[0]["title"] == "Drishyam"
    assert db.delete_watch_item("drishyam-2015") is True


def test_sentiment_analyzer_scoring_and_negation():
    scores = extract_explicit_scores(["IMDb 8.8/10, Rotten Tomatoes 94%, Times of India 4.5/5"])
    assert len(scores) == 3

    pos = score_text_sentiment("A brilliant masterpiece with superb performances")
    neg_flipped = score_text_sentiment("Not boring at all, never dull")
    bad = score_text_sentiment("Awful, tedious, and disappointing mess")
    assert pos > 2.0
    assert neg_flipped > 0
    assert bad < -2.0

    dossier = {
        "movie_id": "12th-fail-2023",
        "title": "12th Fail",
        "year": 2023,
        "language": "Hindi",
        "genres": ["Drama", "Biography"],
        "overview": "Based on the true story of an IPS officer.",
        "review_snippets": [
            {"source": "The Hindu", "title": "Review", "snippet": "A brilliant and moving triumph 9/10!", "url": "https://example.com"},
            {"source": "Times of India", "title": "Critics", "snippet": "4.5/5 inspiring performances.", "url": "https://example.com/2"},
        ],
    }
    analyzed = analyze_movie_reviews(dossier)
    assert 8.0 <= analyzed["ai_rating"] <= 9.8
    assert "Hindi" in analyzed["basic_type"]
    assert analyzed["sentiment_breakdown"]["positive"] >= 50


def test_hybrid_recommender_dynamic_pool():
    rec = HybridRecommender()
    taste = {
        "preferred_languages": ["Hindi", "Tamil"],
        "favorite_genres": ["Thriller", "Crime"],
        "preferred_vibes": ["Suspenseful", "Mind-Bending"],
        "preferred_pacing": "Any",
        "min_rating": 7.5,
        "era_preference": "Any",
        "disliked_genres": [],
    }
    history = [
        {
            "movie_id": "drishyam-2015",
            "title": "Drishyam",
            "genres": ["Thriller", "Crime", "Mystery"],
            "vibes": ["Suspenseful", "Mind-Bending"],
            "status": "watched",
            "reaction": "liked",
        }
    ]
    results = rec.recommend(
        taste, history, movies_pool=OFFLINE_FALLBACK_MOVIES, limit=8, exclude_watched=True
    )
    ids = [r["id"] for r in results]
    assert "drishyam-2015" not in ids
    assert any(m["id"] in {"andhadhun-2018", "maharaja-2024"} for m in results[:3])

    dna = rec.compute_taste_dna(taste, history)
    assert dna["stats"]["watched"] == 1
    assert dna["stats"]["liked"] == 1


def test_scene_finder_image_and_mocked_plot(tmp_path: Path, monkeypatch):
    def fake_wiki_scenes(desc: str, limit: int = 5):
        return [
            {
                "title": "3 Idiots",
                "year": 2009,
                "confidence": 92,
                "poster_url": "https://upload.wikimedia.org/wikipedia/en/d/df/3_idiots_poster.jpg",
                "scene_explanation": "Friends reunite near a lake in Ladakh with a yellow scooter.",
            }
        ]

    monkeypatch.setattr("cinesense.scene_finder._search_wikipedia_scenes", fake_wiki_scenes)
    finder = SceneFinder()

    img_path = tmp_path / "frame.png"
    Image.new("RGB", (120, 80), color=(20, 40, 140)).save(img_path)
    mood = analyze_image_mood(img_path)
    assert mood["dimensions"] == "120x80"

    res = finder.find_movie(description="friends reunite in Ladakh yellow scooter", image_path=img_path)
    assert res["matches"][0]["title"] == "3 Idiots"
    assert res["matches"][0]["poster_url"].startswith("https://")
    assert "visual_analysis" in res


def test_flask_api_endpoints(tmp_path: Path, monkeypatch):
    def fake_gather(query: str, omdb_key: str = ""):
        return {
            "movie_id": "12th-fail-2023",
            "title": "12th Fail",
            "year": 2023,
            "genres": ["Drama", "Biography"],
            "vibes": ["Feel-Good"],
            "pacing": "Medium",
            "language": "Hindi",
            "director": "Vidhu Vinod Chopra",
            "cast": ["Vikrant Massey"],
            "base_rating": 8.8,
            "overview": "Inspiring story of Manoj Kumar Sharma.",
            "poster_url": "https://upload.wikimedia.org/wikipedia/en/f/f2/12th_Fail_poster.jpeg",
            "review_snippets": [
                {"source": "The Hindu", "title": "9/10", "snippet": "Brilliant and moving.", "url": "https://thehindu.com"}
            ],
            "sources_used": ["Mock Press"],
        }

    monkeypatch.setattr("app.gather_movie_web_context", fake_gather)
    monkeypatch.setattr(
        "app.fetch_where_to_watch",
        lambda q, year=None: {
            "country": "IN",
            "stream": [{"provider": "JioHotstar", "type": "Stream", "price": None, "url": "https://hotstar.com"}],
            "rent_buy": [],
            "justwatch_url": "https://www.justwatch.com/in/movie/12th-fail",
        },
    )
    monkeypatch.setattr(
        "app.fetch_latest_releases",
        lambda year_min=2025, year_max=2026, mode="all", limit=18: [
            {
                "id": "jailer-2-2026",
                "title": "Jailer 2",
                "year": 2026,
                "genres": ["Action", "Thriller"],
                "poster_url": "https://images.justwatch.com/poster/344289025/s592/jailer-2-2026.jpg",
                "imdb_score": 8.0,
                "status_label": "In Theatres",
                "platforms": [],
                "in_theatres": True,
            }
        ],
    )
    monkeypatch.setattr(
        "cinesense.scene_finder._search_wikipedia_scenes",
        lambda desc, limit=5: [{"title": "Drishyam", "year": 2015, "confidence": 90, "poster_url": "https://example.com/p.jpg", "scene_explanation": "Panaji alibi."}],
    )

    app = create_app(db_path=tmp_path / "api.db", enable_live_cloud=False)
    with app.app_context():
        pass

    # Pre-seed cloud_movies for deterministic test without network wait
    db = Database(db_path=tmp_path / "api.db")
    db.upsert_cloud_movies(OFFLINE_FALLBACK_MOVIES)

    client = app.test_client()
    assert client.get("/").status_code == 200

    boot = client.get("/api/bootstrap").get_json()
    assert len(boot["recommendations"]) > 0
    assert all(r.get("poster_url") for r in boot["recommendations"])

    analyzed = client.get("/api/movie/analyze?q=12th%20Fail").get_json()
    assert analyzed["title"] == "12th Fail"
    assert analyzed["poster_url"].startswith("https://")

    wtw = client.get("/api/where-to-watch?q=12th%20Fail&year=2023").get_json()
    assert wtw["where_to_watch"]["stream"][0]["provider"] == "JioHotstar"

    latest = client.get("/api/latest-releases?mode=all&year=2026").get_json()
    assert latest["releases"][0]["title"] == "Jailer 2"

    buf = io.BytesIO()
    Image.new("RGB", (64, 64), color=(220, 180, 60)).save(buf, format="PNG")
    buf.seek(0)
    chat = client.post(
        "/api/scene-chat",
        data={"description": "family trip to Panaji", "image": (buf, "scene.png")},
        content_type="multipart/form-data",
    ).get_json()
    assert chat["matches"][0]["title"] == "Drishyam"

    hist = client.post(
        "/api/history",
        json={"movie_id": "drishyam-2015", "title": "Drishyam", "status": "watched", "reaction": "liked"},
    ).get_json()
    assert len(hist["watch_history"]) == 1
    assert all(r["id"] != "drishyam-2015" for r in hist["recommendations"])
