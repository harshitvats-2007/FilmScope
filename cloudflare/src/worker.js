/**
 * FilmScope Cloudflare Worker Entrypoint (Free-Tier Edge Hosting + D1 + Static Assets).
 */

import { ALL_GENRES, ALL_LANGUAGES, ALL_VIBES } from "./catalog.js";
import {
  fetchAndCacheCloudMovies,
  fetchLatestReleases,
  fetchWhereToWatch,
  gatherMovieWebContext,
  searchImdbSuggestions,
} from "./crawler.js";
import { D1Database } from "./db.js";
import { HybridRecommender } from "./recommender.js";
import { SceneFinder } from "./scene_finder.js";
import { analyzeMovieReviews } from "./sentiment.js";

const ALLOWED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const SESSION_COOKIE = "filmscope_session";

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function parseCookies(cookieHeader) {
  const out = {};
  for (const part of (cookieHeader || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

async function getHmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

function bytesToB64Url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function b64UrlToBytes(str) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + pad).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function readSession(request, secret) {
  const raw = parseCookies(request.headers.get("Cookie"))[SESSION_COOKIE];
  if (!raw || !raw.includes(".")) return {};
  const [payloadB64, sigB64] = raw.split(".", 2);
  try {
    const key = await getHmacKey(secret);
    const ok = await crypto.subtle.verify(
      "HMAC",
      key,
      b64UrlToBytes(sigB64),
      new TextEncoder().encode(payloadB64)
    );
    if (!ok) return {};
    return JSON.parse(new TextDecoder().decode(b64UrlToBytes(payloadB64)));
  } catch {
    return {};
  }
}

async function encodeSessionCookie(sessionData, secret, isHttps) {
  const payloadB64 = bytesToB64Url(new TextEncoder().encode(JSON.stringify(sessionData)));
  const key = await getHmacKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64))
  );
  const token = `${payloadB64}.${bytesToB64Url(sig)}`;
  const secureFlag = isHttps ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secureFlag}`;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/og-image.png" && request.method === "GET") {
      const cache = caches.default;
      const cached = await cache.match(request);
      if (cached) return cached;
      const upstream = await fetch(
        "https://raw.githubusercontent.com/harshitvats-2007/FilmScope/main/cloudflare/public/og-image.png"
      );
      if (upstream.ok) {
        const resp = new Response(upstream.body, {
          headers: {
            "Content-Type": "image/png",
            "Cache-Control": "public, max-age=86400",
            "X-Content-Type-Options": "nosniff",
          },
        });
        ctx.waitUntil(cache.put(request, resp.clone()));
        return resp;
      }
      return new Response("Not found", { status: 404 });
    }

    if (!path.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    if (path === "/api/health" && request.method === "GET") {
      return jsonResponse({ status: "ok", runtime: "cloudflare-workers-d1" });
    }

    const sessionSecret = env.SESSION_SECRET || "filmscope-cf-edge-default-secret";
    const sess = await readSession(request, sessionSecret);
    const geminiKey = String(sess.gemini_api_key || env.GEMINI_API_KEY || "").trim();
    const omdbKey = String(sess.omdb_api_key || env.OMDB_API_KEY || "").trim();
    const aiStatus = () => ({
      gemini_enabled: Boolean(geminiKey),
      omdb_enabled: Boolean(omdbKey),
      mode_label: geminiKey ? "Gemini + Live Web" : "Live Web + NLP",
    });

    const db = new D1Database(env.DB);
    const recommender = new HybridRecommender();
    const sceneFinder = new SceneFinder();

    try {
      if (path === "/api/bootstrap" && request.method === "GET") {
        const taste = await db.getTasteProfile();
        const history = await db.listWatchHistory();
        const [pool, latest] = await Promise.all([
          fetchAndCacheCloudMovies(db, taste, history),
          fetchLatestReleases({ limit: 12 }),
        ]);
        const recs = recommender.recommend(taste, history, {
          moviesPool: pool,
          limit: 16,
          excludeWatched: true,
        });
        const dna = recommender.computeTasteDna(taste, history);
        const cloudCount = await db.countCloudMovies();
        return jsonResponse({
          genres: ALL_GENRES,
          vibes: ALL_VIBES,
          languages: ALL_LANGUAGES,
          taste,
          watch_history: history,
          taste_dna: dna,
          recommendations: recs,
          latest_releases: latest,
          cloud_count: cloudCount,
          ai_status: aiStatus(),
        });
      }

      if (path === "/api/latest-releases" && request.method === "GET") {
        const mode = (url.searchParams.get("mode") || "all").trim();
        const yearParam = (url.searchParams.get("year") || "all").trim();
        const yMin = yearParam === "2026" ? 2026 : 2025;
        const yMax = yearParam === "2025" ? 2025 : 2026;
        const releases = await fetchLatestReleases({ yearMin: yMin, yearMax: yMax, mode, limit: 18 });
        return jsonResponse({ releases });
      }

      if (path === "/api/search/suggest" && request.method === "GET") {
        const q = (url.searchParams.get("q") || "").trim();
        if (q.length < 2) return jsonResponse({ suggestions: [] });
        return jsonResponse({ suggestions: await searchImdbSuggestions(q, 6) });
      }

      if (path === "/api/where-to-watch" && request.method === "GET") {
        const q = (url.searchParams.get("q") || "").trim();
        const yearRaw = (url.searchParams.get("year") || "").trim();
        const year = /^\d+$/.test(yearRaw) ? Number(yearRaw) : null;
        if (!q) return jsonResponse({ error: "Movie title is required." }, 400);
        return jsonResponse({ title: q, year, where_to_watch: await fetchWhereToWatch(q, year) });
      }

      if (path === "/api/movie/analyze" && request.method === "GET") {
        const query = (url.searchParams.get("q") || "").trim();
        const refresh = url.searchParams.get("refresh") === "1";
        if (!query) return jsonResponse({ error: "Please enter a movie title to search." }, 400);

        const cacheKey = `${query.toLowerCase()}::${geminiKey ? "ai" : "nlp"}`;
        if (!refresh) {
          const cached = await db.getCachedMovie(cacheKey);
          if (cached) {
            cached.from_cache = true;
            cached.history_state = await db.getWatchItem(cached.movie_id);
            return jsonResponse(cached);
          }
        }

        const dossier = await gatherMovieWebContext(query, omdbKey);
        const analyzed = await analyzeMovieReviews(dossier, geminiKey);
        analyzed.from_cache = false;
        await db.setCachedMovie(cacheKey, analyzed);

        await db.upsertCloudMovies([
          {
            id: analyzed.movie_id,
            title: analyzed.title,
            year: analyzed.year || 2023,
            genres: analyzed.genres || ["Drama"],
            vibes: analyzed.vibes || [],
            pacing: analyzed.pacing || "Medium",
            language: analyzed.language || "Hindi",
            director: analyzed.director || null,
            cast: analyzed.cast || [],
            base_rating: analyzed.ai_rating || 7.5,
            poster_url: analyzed.poster_url || null,
            wiki_url: analyzed.wiki_url || null,
            overview: analyzed.overview || "",
            source: "Searched Online",
          },
        ]);

        analyzed.history_state = await db.getWatchItem(analyzed.movie_id);
        return jsonResponse(analyzed);
      }

      if (path === "/api/recommendations" && request.method === "GET") {
        const mood = (url.searchParams.get("mood") || "").trim();
        const language = (url.searchParams.get("language") || "").trim();
        const refresh = url.searchParams.get("refresh") === "1";
        const excludeWatched = (url.searchParams.get("exclude_watched") || "true").toLowerCase() !== "false";

        const taste = await db.getTasteProfile();
        const history = await db.listWatchHistory();
        const pool = await fetchAndCacheCloudMovies(db, taste, history, { mood, forceRefresh: refresh });
        const recs = recommender.recommend(taste, history, {
          moviesPool: pool,
          limit: 16,
          moodFilter: mood,
          languageFilter: language,
          excludeWatched,
        });
        const dna = recommender.computeTasteDna(taste, history);
        const cloudCount = await db.countCloudMovies();
        return jsonResponse({ recommendations: recs, taste_dna: dna, cloud_count: cloudCount });
      }

      if (path === "/api/taste" && request.method === "POST") {
        const payload = await request.json().catch(() => ({}));
        const updated = await db.saveTasteProfile(payload || {});
        const history = await db.listWatchHistory();
        const pool = await fetchAndCacheCloudMovies(db, updated, history, { forceRefresh: true });
        const recs = recommender.recommend(updated, history, {
          moviesPool: pool,
          limit: 16,
          excludeWatched: true,
        });
        const dna = recommender.computeTasteDna(updated, history);
        const cloudCount = await db.countCloudMovies();
        return jsonResponse({ taste: updated, recommendations: recs, taste_dna: dna, cloud_count: cloudCount });
      }

      if (path === "/api/history" && request.method === "POST") {
        const payload = await request.json().catch(() => ({}));
        const title = String(payload?.title || "").trim();
        let movieId = String(payload?.movie_id || "").trim();
        if (!title && !movieId) return jsonResponse({ error: "Movie title is required." }, 400);
        if (!movieId) movieId = title.toLowerCase().replace(/\s+/g, "-");

        const item = await db.upsertWatchItem({
          movie_id: movieId,
          title: title || movieId,
          year: payload.year ?? null,
          genres: payload.genres?.length ? payload.genres : ["Drama"],
          vibes: payload.vibes || [],
          status: payload.status || "watched",
          reaction: payload.reaction || "liked",
          user_rating: payload.user_rating ?? null,
          poster_url: payload.poster_url ?? null,
        });

        const taste = await db.getTasteProfile();
        const history = await db.listWatchHistory();
        const pool = await fetchAndCacheCloudMovies(db, taste, history);
        const recs = recommender.recommend(taste, history, {
          moviesPool: pool,
          limit: 16,
          excludeWatched: true,
        });
        const dna = recommender.computeTasteDna(taste, history);
        return jsonResponse({ item, watch_history: history, recommendations: recs, taste_dna: dna });
      }

      if (path.startsWith("/api/history/") && request.method === "DELETE") {
        const movieId = decodeURIComponent(path.slice("/api/history/".length));
        const deleted = await db.deleteWatchItem(movieId);
        const taste = await db.getTasteProfile();
        const history = await db.listWatchHistory();
        const pool = await fetchAndCacheCloudMovies(db, taste, history);
        const recs = recommender.recommend(taste, history, {
          moviesPool: pool,
          limit: 16,
          excludeWatched: true,
        });
        const dna = recommender.computeTasteDna(taste, history);
        return jsonResponse({ deleted, watch_history: history, recommendations: recs, taste_dna: dna });
      }

      if (path === "/api/scene-chat" && request.method === "POST") {
        let description = "";
        let imageBytes = null;
        let mimeType = "image/jpeg";
        let originalFilename = "";

        const contentType = request.headers.get("content-type") || "";
        if (contentType.includes("multipart/form-data")) {
          const form = await request.formData();
          description = String(form.get("description") || "").trim();
          const file = form.get("image");
          if (file && typeof file === "object" && file.size > 0) {
            if (file.size > MAX_UPLOAD_BYTES) {
              return jsonResponse({ error: "Image exceeds 8 MB limit." }, 400);
            }
            originalFilename = file.name || "upload.jpg";
            const dot = originalFilename.lastIndexOf(".");
            const ext = dot !== -1 ? originalFilename.slice(dot).toLowerCase() : "";
            if (!ALLOWED_IMAGE_EXTS.has(ext)) {
              return jsonResponse({ error: "Unsupported image format. Use PNG, JPG, or WEBP." }, 400);
            }
            mimeType = file.type || (ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg");
            imageBytes = new Uint8Array(await file.arrayBuffer());
          }
        } else {
          const payload = await request.json().catch(() => ({}));
          description = String(payload?.description || "").trim();
        }

        if (!description && !imageBytes) {
          return jsonResponse({ error: "Please describe a scene or upload a scene image." }, 400);
        }

        const result = await sceneFinder.findMovie({
          description,
          imageBytes,
          mimeType,
          originalFilename,
          geminiApiKey: geminiKey,
        });
        const topMatch = result.matches?.[0]?.title || null;
        ctx.waitUntil(
          db.logSceneQuery(description || "[Image Upload]", Boolean(imageBytes), topMatch, result)
        );
        return jsonResponse(result);
      }

      if (path === "/api/settings" && request.method === "POST") {
        const payload = await request.json().catch(() => ({}));
        const nextSess = { ...sess };
        if ("gemini_api_key" in (payload || {})) {
          nextSess.gemini_api_key = String(payload.gemini_api_key || "").trim();
        }
        if ("omdb_api_key" in (payload || {})) {
          nextSess.omdb_api_key = String(payload.omdb_api_key || "").trim();
        }
        const cookie = await encodeSessionCookie(
          nextSess,
          sessionSecret,
          url.protocol === "https:"
        );
        const updatedGemini = Boolean(nextSess.gemini_api_key || env.GEMINI_API_KEY);
        const updatedOmdb = Boolean(nextSess.omdb_api_key || env.OMDB_API_KEY);
        return jsonResponse(
          {
            ai_status: {
              gemini_enabled: updatedGemini,
              omdb_enabled: updatedOmdb,
              mode_label: updatedGemini ? "Gemini + Live Web" : "Live Web + NLP",
            },
          },
          200,
          { "Set-Cookie": cookie }
        );
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (err) {
      return jsonResponse({ error: "Internal server error", detail: err?.message || "Unknown error" }, 500);
    }
  },
};
