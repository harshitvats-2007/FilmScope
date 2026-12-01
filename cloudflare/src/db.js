/**
 * Cloudflare D1 persistence layer matching cinesense/database.py.
 */

import { DEFAULT_TASTE } from "./catalog.js";

function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

function rowToWatchItem(row) {
  return {
    movie_id: row.movie_id,
    title: row.title,
    year: row.year,
    genres: JSON.parse(row.genres_json || "[]"),
    vibes: JSON.parse(row.vibes_json || "[]"),
    status: row.status,
    reaction: row.reaction,
    user_rating: row.user_rating,
    poster_url: row.poster_url,
    updated_at: row.updated_at,
  };
}

export class D1Database {
  constructor(db) {
    this.db = db;
  }

  async getTasteProfile() {
    const row = await this.db
      .prepare("SELECT taste_json, updated_at FROM user_taste WHERE id = 1")
      .first();
    if (!row) {
      const now = nowIso();
      await this.db
        .prepare("INSERT OR IGNORE INTO user_taste (id, taste_json, updated_at) VALUES (1, ?, ?)")
        .bind(JSON.stringify(DEFAULT_TASTE), now)
        .run();
      return { ...DEFAULT_TASTE, updated_at: now };
    }
    const parsed = JSON.parse(row.taste_json || "{}");
    return { ...DEFAULT_TASTE, ...parsed, updated_at: row.updated_at };
  }

  async saveTasteProfile(profile) {
    const current = await this.getTasteProfile();
    delete current.updated_at;
    for (const key of Object.keys(DEFAULT_TASTE)) {
      if (key in profile) {
        current[key] = profile[key];
      }
    }
    const now = nowIso();
    await this.db
      .prepare(
        `INSERT INTO user_taste (id, taste_json, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET taste_json = excluded.taste_json, updated_at = excluded.updated_at`
      )
      .bind(JSON.stringify(current), now)
      .run();
    return { ...current, updated_at: now };
  }

  async upsertWatchItem({
    movie_id,
    title,
    year = null,
    genres = [],
    vibes = [],
    status = "watched",
    reaction = "liked",
    user_rating = null,
    poster_url = null,
  }) {
    const now = nowIso();
    await this.db
      .prepare(
        `INSERT INTO watch_history (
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
           updated_at = excluded.updated_at`
      )
      .bind(
        movie_id,
        title,
        year ?? null,
        JSON.stringify(genres || []),
        JSON.stringify(vibes || []),
        status,
        reaction,
        user_rating ?? null,
        poster_url ?? null,
        now
      )
      .run();
    return (await this.getWatchItem(movie_id)) || {};
  }

  async getWatchItem(movieId) {
    const row = await this.db
      .prepare("SELECT * FROM watch_history WHERE movie_id = ?")
      .bind(movieId)
      .first();
    return row ? rowToWatchItem(row) : null;
  }

  async listWatchHistory() {
    const { results } = await this.db
      .prepare("SELECT * FROM watch_history ORDER BY updated_at DESC")
      .all();
    return (results || []).map(rowToWatchItem);
  }

  async deleteWatchItem(movieId) {
    const info = await this.db
      .prepare("DELETE FROM watch_history WHERE movie_id = ?")
      .bind(movieId)
      .run();
    return (info?.meta?.changes || 0) > 0;
  }

  async getCachedMovie(cacheKey) {
    const row = await this.db
      .prepare("SELECT payload_json, updated_at FROM movie_cache WHERE cache_key = ?")
      .bind(cacheKey.toLowerCase().trim())
      .first();
    if (!row) return null;
    const payload = JSON.parse(row.payload_json);
    payload.cached_at = row.updated_at;
    return payload;
  }

  async setCachedMovie(cacheKey, payload) {
    await this.db
      .prepare(
        `INSERT INTO movie_cache (cache_key, payload_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`
      )
      .bind(cacheKey.toLowerCase().trim(), JSON.stringify(payload), nowIso())
      .run();
  }

  async upsertCloudMovies(movies) {
    if (!movies || !movies.length) return;
    const now = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO cloud_movies (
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
         updated_at = excluded.updated_at`
    );

    const batch = movies.map((m) =>
      stmt.bind(
        m.id,
        m.title,
        m.year ?? null,
        m.language || "Hindi",
        JSON.stringify(m.genres || []),
        JSON.stringify(m.vibes || []),
        m.overview || "",
        m.poster_url ?? null,
        m.base_rating ?? null,
        JSON.stringify(m),
        now
      )
    );
    await this.db.batch(batch);
  }

  async listCloudMovies(limit = 120) {
    const { results } = await this.db
      .prepare("SELECT payload_json FROM cloud_movies ORDER BY updated_at DESC LIMIT ?")
      .bind(limit)
      .all();
    return (results || []).map((r) => JSON.parse(r.payload_json));
  }

  async countCloudMovies() {
    const row = await this.db.prepare("SELECT COUNT(*) AS c FROM cloud_movies").first();
    return row ? Number(row.c) : 0;
  }

  async logSceneQuery(queryText, hasImage, topMatch, responseData) {
    await this.db
      .prepare(
        `INSERT INTO scene_queries (query_text, has_image, top_match, response_json, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(queryText, hasImage ? 1 : 0, topMatch ?? null, JSON.stringify(responseData), nowIso())
      .run();
  }
}
