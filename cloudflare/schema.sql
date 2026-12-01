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
