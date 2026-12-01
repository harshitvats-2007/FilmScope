/**
 * Lightweight pure-JS Hybrid Recommendation Engine (1,2-gram TF-IDF + Cosine Similarity + Taste DNA).
 * Designed to execute well inside Cloudflare Workers 10 ms Free-plan CPU limits.
 */

import { OFFLINE_FALLBACK_MOVIES } from "./catalog.js";

const ENGLISH_STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "in", "on", "at", "of", "to", "for", "with", "is", "are", "was",
  "were", "be", "been", "being", "by", "as", "from", "that", "this", "it", "its", "into", "about",
  "who", "whom", "which", "after", "before", "over", "under", "through", "between", "while", "when",
  "where", "their", "they", "them", "his", "her", "he", "she", "has", "have", "had", "but", "not",
]);

function movieDocument(movie) {
  return [
    movie.title || "",
    (movie.genres || []).join(" "),
    (movie.vibes || []).join(" "),
    movie.pacing || "",
    movie.language || "",
    movie.director || "",
    (movie.cast || []).join(" "),
    movie.overview || "",
  ].join(" ");
}

function tokenize12Gram(text) {
  const raw = (text || "").toLowerCase().match(/[a-z0-9]{2,}/g) || [];
  const words = raw.filter((w) => !ENGLISH_STOPWORDS.has(w));
  const counts = new Map();
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    counts.set(w, (counts.get(w) || 0) + 1);
    if (i + 1 < words.length) {
      const bi = `${w} ${words[i + 1]}`;
      counts.set(bi, (counts.get(bi) || 0) + 1);
    }
  }
  return counts;
}

function buildTfidfIndex(docs) {
  const docTermCounts = docs.map(tokenize12Gram);
  const df = new Map();
  for (const counts of docTermCounts) {
    for (const term of counts.keys()) {
      df.set(term, (df.get(term) || 0) + 1);
    }
  }
  const nDocs = docs.length;
  const idf = new Map();
  for (const [term, freq] of df.entries()) {
    idf.set(term, Math.log((1 + nDocs) / (1 + freq)) + 1);
  }

  const vectorize = (counts) => {
    const vec = new Map();
    let normSq = 0;
    for (const [term, tf] of counts.entries()) {
      const weight = idf.get(term);
      if (!weight) continue;
      const val = tf * weight;
      vec.set(term, val);
      normSq += val * val;
    }
    const norm = Math.sqrt(normSq);
    if (norm > 0) {
      for (const [term, val] of vec.entries()) {
        vec.set(term, val / norm);
      }
    }
    return vec;
  };

  return {
    docVecs: docTermCounts.map(vectorize),
    transform: (text) => vectorize(tokenize12Gram(text)),
  };
}

function cosineSim(vecA, vecB) {
  if (!vecA.size || !vecB.size) return 0;
  const [small, large] = vecA.size <= vecB.size ? [vecA, vecB] : [vecB, vecA];
  let dot = 0;
  for (const [term, val] of small.entries()) {
    const other = large.get(term);
    if (other) dot += val * other;
  }
  return dot;
}

export class HybridRecommender {
  tasteQuery(taste) {
    const tokens = [];
    for (const g of taste.favorite_genres || []) tokens.push(g, g, g);
    for (const v of taste.preferred_vibes || []) tokens.push(v, v, v);
    if (taste.preferred_pacing && taste.preferred_pacing !== "Any") tokens.push(taste.preferred_pacing);
    for (const lang of taste.preferred_languages || []) tokens.push(lang, lang);
    if (taste.bio_notes) tokens.push(String(taste.bio_notes));
    return tokens.length ? tokens.join(" ") : "Hindi Thriller Drama";
  }

  computeTasteDna(taste, watchHistory) {
    const genreWeights = new Map();
    const vibeWeights = new Map();
    const inc = (map, k, d) => map.set(k, (map.get(k) || 0) + d);

    for (const g of taste.favorite_genres || []) inc(genreWeights, g, 3);
    for (const v of taste.preferred_vibes || []) inc(vibeWeights, v, 3);

    let watchedCount = 0;
    let likedCount = 0;
    let watchlistCount = 0;

    for (const item of watchHistory || []) {
      if (item.status === "watchlist") watchlistCount += 1;
      else watchedCount += 1;
      const reaction = item.reaction || "liked";
      const delta = reaction === "liked" ? 2 : reaction === "disliked" ? -2 : 1;
      if (reaction === "liked") likedCount += 1;
      for (const g of item.genres || []) inc(genreWeights, g, delta);
      for (const v of item.vibes || []) inc(vibeWeights, v, delta);
    }

    const topSorted = (map) =>
      [...map.entries()]
        .filter(([, v]) => v > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([name, score]) => ({ name, score: Math.max(1, score) }));

    return {
      top_genres: topSorted(genreWeights),
      top_vibes: topSorted(vibeWeights),
      stats: { watched: watchedCount, liked: likedCount, watchlist: watchlistCount },
    };
  }

  recommend(
    taste,
    watchHistory,
    { moviesPool = null, limit = 16, moodFilter = "", languageFilter = "", excludeWatched = true } = {}
  ) {
    const pool = moviesPool && moviesPool.length ? moviesPool : OFFLINE_FALLBACK_MOVIES;
    if (!pool.length) return [];

    const index = buildTfidfIndex(pool.map(movieDocument));
    const idToIdx = new Map(pool.map((m, idx) => [m.id, idx]));

    const historyById = new Map();
    const watchedIds = new Set();
    const watchedTitles = new Set();
    const likedIndices = [];
    const dislikedIndices = [];
    const likedGenres = new Map();
    const likedVibes = new Map();
    const likedTitlesByIdx = new Map();

    for (const item of watchHistory || []) {
      historyById.set(item.movie_id, item);
      if (item.status === "watched") {
        watchedIds.add(item.movie_id);
        watchedTitles.add((item.title || "").toLowerCase());
      }
      const idx = idToIdx.get(item.movie_id);
      const reaction = item.reaction || "liked";
      if (reaction === "liked") {
        for (const g of item.genres || []) likedGenres.set(g, (likedGenres.get(g) || 0) + 1);
        for (const v of item.vibes || []) likedVibes.set(v, (likedVibes.get(v) || 0) + 1);
        if (idx !== undefined) {
          likedIndices.push(idx);
          likedTitlesByIdx.set(idx, item.title);
        }
      } else if (reaction === "disliked" && idx !== undefined) {
        dislikedIndices.push(idx);
      }
    }

    const tasteVec = index.transform(this.tasteQuery(taste));
    const favGenres = new Set(taste.favorite_genres || []);
    const prefVibes = new Set(taste.preferred_vibes || []);
    const dislikedGenres = new Set(taste.disliked_genres || []);
    const prefLangs = new Set(taste.preferred_languages || []);
    const prefPacing = taste.preferred_pacing || "Any";
    const minRating = Number(taste.min_rating || 0) || 0;
    const eraPref = taste.era_preference || "Any";

    const scored = [];
    const seenTitles = new Set();

    for (let idx = 0; idx < pool.length; idx++) {
      const movie = pool[idx];
      const tLow = (movie.title || "").toLowerCase();
      if (seenTitles.has(tLow)) continue;
      if (excludeWatched && (watchedIds.has(movie.id) || watchedTitles.has(tLow))) continue;

      if (moodFilter) {
        const mLow = moodFilter.toLowerCase();
        const inVibes = (movie.vibes || []).some((v) => v.toLowerCase() === mLow);
        const inGenres = (movie.genres || []).some((g) => g.toLowerCase() === mLow);
        if (!inVibes && !inGenres) continue;
      }
      if (languageFilter && (movie.language || "").toLowerCase() !== languageFilter.toLowerCase()) {
        continue;
      }

      seenTitles.add(tLow);
      let score = 0;
      const reasons = [];

      const genreHits = (movie.genres || []).filter((g) => favGenres.has(g));
      const vibeHits = (movie.vibes || []).filter((v) => prefVibes.has(v));
      if (genreHits.length) {
        score += genreHits.length * 1.4;
        reasons.push([...new Set(genreHits)].sort().join(", "));
      }
      if (vibeHits.length) {
        score += vibeHits.length * 1.1;
        reasons.push([...new Set(vibeHits)].sort().slice(0, 2).join(", "));
      }

      const badHits = (movie.genres || []).filter((g) => dislikedGenres.has(g));
      if (badHits.length) score -= badHits.length * 2.5;

      if (prefLangs.size && prefLangs.has(movie.language)) score += 1.2;
      if (prefPacing !== "Any" && movie.pacing === prefPacing) score += 0.6;

      const year = Number(movie.year || 2018);
      if (eraPref === "Modern (2015+)" && year >= 2015) score += 0.8;
      else if (eraPref === "2000s-2014" && year >= 2000 && year <= 2014) score += 0.8;
      else if (eraPref === "Classic (<2000)" && year < 2000) score += 0.8;

      const rating = Number(movie.base_rating || 7.4);
      if (rating < minRating) score -= (minRating - rating) * 1.6;
      else score += (rating - 7.0) * 0.45;

      if (movie.poster_url) score += 0.4;

      const movieVec = index.docVecs[idx];
      score += cosineSim(tasteVec, movieVec) * 4.5;

      if (likedIndices.length) {
        let sumSim = 0;
        let maxLikedSim = -1;
        let bestLikedTitle = null;
        for (const li of likedIndices) {
          const sim = cosineSim(index.docVecs[li], movieVec);
          sumSim += sim;
          if (sim > maxLikedSim) {
            maxLikedSim = sim;
            bestLikedTitle = likedTitlesByIdx.get(li);
          }
        }
        score += (sumSim / likedIndices.length) * 6.0;
        if (maxLikedSim > 0.08 && bestLikedTitle) {
          reasons.push(`Similar to ${bestLikedTitle}`);
        }
      } else {
        const histGenreHits = (movie.genres || []).filter((g) => likedGenres.has(g));
        if (histGenreHits.length) score += histGenreHits.length * 0.9;
      }

      if (dislikedIndices.length) {
        let maxDis = 0;
        for (const di of dislikedIndices) {
          const sim = cosineSim(index.docVecs[di], movieVec);
          if (sim > maxDis) maxDis = sim;
        }
        score -= maxDis * 4.0;
      }

      if (!reasons.length) {
        reasons.push(`${movie.language || "Indian"} ${(movie.genres && movie.genres[0]) || "Drama"}`);
      }

      const matchPct = Math.max(55, Math.min(98, Math.round(60 + score * 4.5)));
      scored.push({
        ...movie,
        match_score: matchPct,
        reasons: reasons.slice(0, 3),
        history_state: historyById.get(movie.id) || null,
        _sort_score: score,
      });
    }

    scored.sort((a, b) => b._sort_score - a._sort_score || (b.base_rating || 0) - (a.base_rating || 0));
    return scored.slice(0, limit).map(({ _sort_score, ...rest }) => rest);
  }
}
