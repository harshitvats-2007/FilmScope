/**
 * Live internet movie crawler & Wikipedia cloud discovery for Cloudflare Workers.
 * Uses native Workers fetch() + Promise.allSettled() with timeouts.
 */

import { ALL_GENRES, ALL_LANGUAGES, OFFLINE_FALLBACK_MOVIES } from "./catalog.js";
import { VIBE_KEYWORDS } from "./sentiment.js";

const WIKI_HEADERS = {
  "User-Agent": "FilmScope/1.0 (https://filmscope.harshitvats.workers.dev)",
};
const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
};
const TIMEOUT_MS = 6500;

export function slugify(title, year = null) {
  const base = (title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return year ? `${base}-${year}` : base;
}

function unescapeHtml(str) {
  return (str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function cleanHtmlText(raw) {
  return unescapeHtml(raw)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isFilmPage(title, extract) {
  const tLow = (title || "").toLowerCase();
  if (tLow.startsWith("list of ") || tLow.startsWith("cinema of ") || tLow.includes("filmography")) {
    return false;
  }
  const lead = (extract || "").slice(0, 240).toLowerCase();
  if (!lead) return false;
  if (
    /\b(is an?|was an?)\b.{0,45}\b(actor|actress|singer|filmmaker|director|producer|politician|cricketer|writer)\b/.test(
      lead
    )
  ) {
    return false;
  }
  return (
    /\b(is a|was a)\s+(?:19\d{2}|20[0-2]\d)\b.*\b(film|movie)\b/.test(lead) ||
    lead.includes("film directed by") ||
    lead.includes("film written") ||
    tLow.includes("(film)") ||
    tLow.includes("film)")
  );
}

async function fetchJson(url, options = {}) {
  try {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchText(url, options = {}) {
  try {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

export async function searchImdbSuggestions(query, limit = 8) {
  const clean = (query || "").trim();
  if (!clean) return [];
  const slug = encodeURIComponent(clean.toLowerCase().replace(/\s+/g, "_"));
  const firstChar = slug && /^[a-z0-9]/i.test(slug[0]) ? slug[0].toLowerCase() : "x";
  const url = `https://v3.sg.media-imdb.com/suggestion/${firstChar}/${slug}.json`;
  const data = await fetchJson(url, { headers: BROWSER_HEADERS });
  const items = data?.d || [];
  const results = [];
  for (const item of items) {
    if (!["movie", "tvMovie", "short"].includes(item.qid)) continue;
    if (!item.l) continue;
    results.push({
      imdb_id: item.id,
      title: item.l,
      year: item.y || null,
      cast: (item.s || "")
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean),
      rank: item.rank || null,
    });
    if (results.length >= limit) break;
  }
  return results;
}

export async function fetchWikipediaFilm(title, year = null) {
  const searchQuery = year ? `${title} ${year} film` : `${title} film`;
  const params = new URLSearchParams({
    action: "query",
    generator: "search",
    gsrsearch: searchQuery,
    gsrlimit: "3",
    prop: "pageimages|extracts|info",
    pithumbsize: "500",
    pilicense: "any",
    inprop: "url",
    explaintext: "1",
    exchars: "2600",
    format: "json",
  });
  const data = await fetchJson(`https://en.wikipedia.org/w/api.php?${params}`, {
    headers: WIKI_HEADERS,
  });
  const pages = Object.values(data?.query?.pages || {});
  if (!pages.length) return {};

  pages.sort((a, b) => (a.index ?? 99) - (b.index ?? 99));
  let chosen = pages[0];
  for (const p of pages) {
    const ext = (p.extract || "").toLowerCase();
    const tLow = (p.title || "").toLowerCase();
    if (tLow.includes("film") || ext.slice(0, 200).includes("film") || ext.slice(0, 300).includes("directed by")) {
      chosen = p;
      break;
    }
  }

  const extract = (chosen.extract || "").trim();
  let thumb = chosen.thumbnail?.source || null;
  if (thumb && thumb.includes("?")) thumb = thumb.split("?")[0];

  const lead = extract.slice(0, 450);
  let detectedYear = year;
  if (!detectedYear) {
    const ym = lead.match(/\b(19\d{2}|20[0-2]\d)\b/);
    if (ym) detectedYear = Number(ym[1]);
  }

  let detectedLang = "English";
  for (const lang of ALL_LANGUAGES) {
    if (new RegExp(`\\b${lang}\\b`, "i").test(lead)) {
      detectedLang = lang;
      break;
    }
  }

  let detectedGenres = ALL_GENRES.filter((g) => new RegExp(`\\b${g}\\b`, "i").test(lead));
  if (!detectedGenres.length) detectedGenres = ["Drama"];

  let director = null;
  const dm = lead.match(/directed (?:and written )?by ([A-Z][a-zA-Z.\- ]{2,35}?)(?:,| and|\.| starring|\n)/);
  if (dm) director = dm[1].trim();

  const receptionSnippets = [];
  const recMatch = extract.match(/(?:Critical reception|Reception|Critical response|Box office)\s*=*\s*([\s\S]+)/i);
  if (recMatch && recMatch[1]) {
    const recText = recMatch[1].trim().slice(0, 500);
    if (recText) {
      receptionSnippets.push({
        title: `Critical Reception — ${chosen.title || title}`,
        snippet: recText,
        url: chosen.fullurl || `https://en.wikipedia.org/wiki/${encodeURIComponent(chosen.title || title)}`,
        source: "Wikipedia Reception",
      });
    }
  }

  let overview = extract.split("\n")[0].trim();
  if (overview.length > 420) {
    overview = overview.slice(0, 417).replace(/\s+\S*$/, "") + "...";
  }
  const cleanTitle = (chosen.title || title).replace(/\s*\([^)]*film[^)]*\)\s*$/i, "").trim();

  return {
    wiki_title: chosen.title,
    title: cleanTitle,
    year: detectedYear,
    language: detectedLang,
    genres: detectedGenres.slice(0, 3),
    director,
    overview,
    full_extract: extract,
    poster_url: thumb,
    wiki_url: chosen.fullurl || null,
    reception_snippets: receptionSnippets,
  };
}

export async function fetchGoogleNewsIndiaReviews(title, year = null, maxItems = 7) {
  const q = year ? `"${title}" ${year} movie review` : `"${title}" movie review`;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-IN&gl=IN&ceid=IN:en`;
  const xml = await fetchText(url, { headers: BROWSER_HEADERS });
  if (!xml) return [];

  const snippets = [];
  const seen = new Set();
  const itemMatches = xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi);
  for (const m of itemMatches) {
    const block = m[1];
    const rawTitle = cleanHtmlText((block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "");
    const link = unescapeHtml((block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i) || [])[1] || "").trim();
    const desc = cleanHtmlText((block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i) || [])[1] || "");
    const sourceName =
      cleanHtmlText((block.match(/<source\b[^>]*>([\s\S]*?)<\/source>/i) || [])[1] || "") || "News Review";

    if (!rawTitle || seen.has(rawTitle)) continue;
    seen.add(rawTitle);

    const snippetText = desc.length > rawTitle.length + 15 ? desc : rawTitle;
    snippets.push({ title: rawTitle, snippet: snippetText, url: link, source: sourceName });
    if (snippets.length >= maxItems) break;
  }
  return snippets;
}

export async function fetchOmdbDetails(title, apiKey = "") {
  if (!apiKey) return {};
  const params = new URLSearchParams({ t: title, apikey: apiKey, plot: "short" });
  const data = await fetchJson(`https://www.omdbapi.com/?${params}`);
  if (!data || data.Response !== "True") return {};

  const poster = data.Poster && data.Poster !== "N/A" ? data.Poster : null;
  const yrRaw = String(data.Year || "").slice(0, 4);
  return {
    title: data.Title,
    year: /^\d{4}$/.test(yrRaw) ? Number(yrRaw) : null,
    genres: String(data.Genre || "")
      .split(",")
      .map((g) => g.trim())
      .filter((g) => g && g !== "N/A"),
    director: data.Director && data.Director !== "N/A" ? data.Director : null,
    cast: String(data.Actors || "")
      .split(",")
      .map((c) => c.trim())
      .filter((c) => c && c !== "N/A"),
    overview: data.Plot && data.Plot !== "N/A" ? data.Plot : null,
    poster_url: poster,
    imdb_rating: data.imdbRating && data.imdbRating !== "N/A" ? data.imdbRating : null,
    language:
      data.Language && data.Language !== "N/A" ? String(data.Language).split(",")[0].trim() : null,
  };
}

const JUSTWATCH_QUERY = `
query GetSearchTitles($country: Country!, $language: Language!, $first: Int!, $filter: TitleFilter) {
  popularTitles(country: $country, first: $first, filter: $filter) {
    edges {
      node {
        objectType
        content(country: $country, language: $language) {
          title
          originalReleaseYear
          fullPath
        }
        offers(country: $country, platform: WEB) {
          monetizationType
          retailPrice(language: $language)
          standardWebURL
          package {
            clearName
            shortName
          }
        }
      }
    }
  }
}`;

const MONETIZATION_LABELS = {
  FLATRATE: "Stream",
  ADS: "Free with Ads",
  FREE: "Free",
  RENT: "Rent",
  BUY: "Buy",
  CINEMA: "In Theatres",
};

const INDIAN_OTT_NAMES = [
  ["Netflix", "https://www.netflix.com/in/"],
  ["Amazon Prime Video", "https://www.primevideo.com/"],
  ["Disney+ Hotstar", "https://www.hotstar.com/in"],
  ["JioHotstar", "https://www.hotstar.com/in"],
  ["JioCinema", "https://www.jiocinema.com/"],
  ["ZEE5", "https://www.zee5.com/"],
  ["SonyLIV", "https://www.sonyliv.com/"],
  ["Aha", "https://www.aha.video/"],
  ["Sun NXT", "https://www.sunnxt.com/"],
];

export async function fetchWhereToWatch(title, year = null, wikiText = "", country = "IN") {
  const streamOffers = [];
  const rentBuyOffers = [];
  const theatreOffers = [];
  let justwatchUrl = null;

  const data = await fetchJson("https://apis.justwatch.com/graphql", {
    method: "POST",
    headers: { ...BROWSER_HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({
      query: JUSTWATCH_QUERY,
      variables: { country, language: "en", first: 5, filter: { searchQuery: title } },
    }),
  });

  const edges = data?.data?.popularTitles?.edges || [];
  const movieNodes = edges.map((e) => e.node).filter((n) => n?.objectType === "MOVIE");
  const needle = (title || "").toLowerCase().trim();
  let chosen = null;

  for (const node of movieNodes) {
    const c = node.content || {};
    const cTitle = (c.title || "").toLowerCase().trim();
    const cYear = c.originalReleaseYear;
    if (cTitle === needle && (!year || !cYear || Math.abs(Number(cYear) - Number(year)) <= 1)) {
      chosen = node;
      break;
    }
  }
  if (!chosen && movieNodes.length) chosen = movieNodes[0];

  if (chosen) {
    const fullPath = chosen.content?.fullPath;
    if (fullPath) justwatchUrl = `https://www.justwatch.com${fullPath}`;
    const seen = new Set();
    for (const off of chosen.offers || []) {
      const provider = off.package?.clearName;
      const mtype = off.monetizationType || "FLATRATE";
      const key = `${provider}::${mtype}`;
      if (!provider || seen.has(key)) continue;
      seen.add(key);
      const entry = {
        provider,
        type: MONETIZATION_LABELS[mtype] || mtype,
        price: off.retailPrice || null,
        url: off.standardWebURL || justwatchUrl,
      };
      if (["FLATRATE", "ADS", "FREE"].includes(mtype)) streamOffers.push(entry);
      else if (mtype === "CINEMA") theatreOffers.push(entry);
      else if (["RENT", "BUY"].includes(mtype)) rentBuyOffers.push(entry);
    }
  }

  if (!streamOffers.length && wikiText) {
    const low = wikiText.toLowerCase();
    for (const [ottName, ottUrl] of INDIAN_OTT_NAMES) {
      if (low.includes(ottName.toLowerCase())) {
        streamOffers.push({
          provider: ottName,
          type: "Mentioned on Wikipedia",
          price: null,
          url: ottUrl,
        });
      }
    }
  }

  return {
    country,
    stream: streamOffers.slice(0, 6),
    theatres: theatreOffers.slice(0, 4),
    rent_buy: rentBuyOffers.slice(0, 6),
    justwatch_url: justwatchUrl || `https://www.justwatch.com/in/search?q=${encodeURIComponent(title)}`,
  };
}

const JUSTWATCH_LATEST_QUERY = `
query GetLatestReleases($country: Country!, $language: Language!, $first: Int!, $filter: TitleFilter) {
  popularTitles(country: $country, first: $first, sortBy: POPULAR, filter: $filter) {
    edges {
      node {
        objectType
        content(country: $country, language: $language) {
          title
          originalReleaseYear
          fullPath
          posterUrl(profile: S592, format: JPG)
          shortDescription
          genres { translation(language: $language) }
          scoring { imdbScore }
        }
        offers(country: $country, platform: WEB) {
          monetizationType
          package { clearName }
        }
      }
    }
  }
}`;

export async function fetchLatestReleases({
  country = "IN",
  yearMin = 2025,
  yearMax = 2026,
  mode = "all",
  limit = 16,
} = {}) {
  const titleFilter = {
    objectTypes: ["MOVIE"],
    releaseYear: { min: yearMin, max: yearMax },
  };
  if (mode === "ott") titleFilter.monetizationTypes = ["FLATRATE", "ADS", "FREE"];
  else if (mode === "theatres") titleFilter.monetizationTypes = ["CINEMA"];

  const data = await fetchJson("https://apis.justwatch.com/graphql", {
    method: "POST",
    headers: { ...BROWSER_HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({
      query: JUSTWATCH_LATEST_QUERY,
      variables: {
        country,
        language: "en",
        first: Math.min(30, limit + 6),
        filter: titleFilter,
      },
    }),
  });

  const edges = data?.data?.popularTitles?.edges || [];
  const releases = [];
  for (const edge of edges) {
    const node = edge.node || {};
    const content = node.content || {};
    const title = (content.title || "").trim();
    if (!title) continue;
    const posterPath = content.posterUrl;
    const posterUrl = posterPath ? `https://images.justwatch.com${posterPath}` : null;
    const year = content.originalReleaseYear || null;
    const genres = (content.genres || []).map((g) => g.translation).filter(Boolean);
    const imdbScore = content.scoring?.imdbScore;

    const streamNames = [];
    let inTheatres = false;
    for (const off of node.offers || []) {
      const mtype = off.monetizationType;
      const name = off.package?.clearName;
      if (mtype === "CINEMA") inTheatres = true;
      else if (["FLATRATE", "ADS", "FREE"].includes(mtype) && name && !streamNames.includes(name)) {
        streamNames.push(name);
      }
    }

    const statusLabel = streamNames.length
      ? "Streaming"
      : inTheatres
      ? "In Theatres"
      : "New Release";

    releases.push({
      id: slugify(title, year),
      title,
      year,
      genres: genres.length ? genres.slice(0, 3) : ["Drama"],
      overview: content.shortDescription || "",
      poster_url: posterUrl,
      imdb_score: imdbScore ? Math.round(Number(imdbScore) * 10) / 10 : null,
      status_label: statusLabel,
      platforms: streamNames.slice(0, 2),
      in_theatres: inTheatres,
      justwatch_url: content.fullPath ? `https://www.justwatch.com${content.fullPath}` : null,
    });
    if (releases.length >= limit) break;
  }
  return releases;
}

export async function gatherMovieWebContext(query, omdbKey = "") {
  const cleanQuery = (query || "").trim();
  const imdbHits = await searchImdbSuggestions(cleanQuery, 3);
  const primaryImdb = imdbHits[0] || {};
  const searchTitle = primaryImdb.title || cleanQuery;
  const hintYear = primaryImdb.year || null;

  const [wikiRes, omdbRes, newsRes, wtwRes] = await Promise.allSettled([
    fetchWikipediaFilm(searchTitle, hintYear),
    fetchOmdbDetails(searchTitle, omdbKey),
    fetchGoogleNewsIndiaReviews(searchTitle, hintYear, 7),
    fetchWhereToWatch(searchTitle, hintYear, ""),
  ]);

  const wiki = wikiRes.status === "fulfilled" ? wikiRes.value || {} : {};
  const omdb = omdbRes.status === "fulfilled" ? omdbRes.value || {} : {};
  const newsReviews = newsRes.status === "fulfilled" ? newsRes.value || [] : [];
  let whereToWatch =
    wtwRes.status === "fulfilled" ? wtwRes.value : await fetchWhereToWatch(searchTitle, hintYear, "");

  if (!whereToWatch.stream?.length && wiki.full_extract) {
    whereToWatch = await fetchWhereToWatch(searchTitle, hintYear || wiki.year, wiki.full_extract);
  }

  const allSnippets = [...(wiki.reception_snippets || []), ...newsReviews];

  let offline = null;
  if (!Object.keys(wiki).length && !Object.keys(primaryImdb).length) {
    const lowQ = cleanQuery.toLowerCase();
    offline =
      OFFLINE_FALLBACK_MOVIES.find(
        (m) => m.title.toLowerCase() === lowQ || m.title.toLowerCase().includes(lowQ)
      ) || null;
  }

  const title = omdb.title || primaryImdb.title || wiki.title || offline?.title || cleanQuery;
  const year = omdb.year || hintYear || wiki.year || offline?.year || null;
  const posterUrl = omdb.poster_url || wiki.poster_url || offline?.poster_url || null;
  const genres = omdb.genres?.length ? omdb.genres : wiki.genres?.length ? wiki.genres : offline?.genres || ["Drama"];
  const language = omdb.language || wiki.language || offline?.language || "Hindi";
  const director = omdb.director || wiki.director || offline?.director || null;
  const cast = omdb.cast?.length ? omdb.cast : primaryImdb.cast?.length ? primaryImdb.cast : offline?.cast || [];
  const overview =
    omdb.overview ||
    wiki.overview ||
    offline?.overview ||
    `Overview gathered from online reviews for ${title}.`;

  const sourcesUsed = [];
  if (newsReviews.length) sourcesUsed.push(`Indian & Global Press (${newsReviews.length})`);
  if (Object.keys(wiki).length) sourcesUsed.push("Wikipedia");
  if (Object.keys(primaryImdb).length) sourcesUsed.push("IMDb Index");
  if (Object.keys(omdb).length) sourcesUsed.push("OMDb");

  return {
    movie_id: slugify(title, year),
    title,
    year,
    genres,
    vibes: offline?.vibes || [],
    pacing: offline?.pacing || "Medium",
    language,
    director,
    cast,
    imdb_id: primaryImdb.imdb_id || null,
    imdb_rating: omdb.imdb_rating || null,
    base_rating: offline?.base_rating || null,
    overview,
    wiki_summary: wiki.full_extract || null,
    wiki_url: wiki.wiki_url || null,
    poster_url: posterUrl,
    where_to_watch: whereToWatch,
    review_snippets: allSnippets.slice(0, 10),
    sources_used: sourcesUsed.length ? sourcesUsed : ["Offline Fallback"],
  };
}

async function hydrateWikiSearchBatch(query, limit = 12) {
  const params = new URLSearchParams({
    action: "query",
    generator: "search",
    gsrsearch: query,
    gsrlimit: String(limit),
    prop: "pageimages|extracts|info",
    pithumbsize: "420",
    pilicense: "any",
    inprop: "url",
    exintro: "1",
    explaintext: "1",
    exchars: "650",
    format: "json",
  });
  const data = await fetchJson(`https://en.wikipedia.org/w/api.php?${params}`, {
    headers: WIKI_HEADERS,
  });
  const pages = Object.values(data?.query?.pages || {});
  const movies = [];

  for (const p of pages) {
    const rawTitle = p.title || "";
    const extract = (p.extract || "").trim();
    if (!isFilmPage(rawTitle, extract)) continue;

    let thumb = p.thumbnail?.source;
    if (!thumb) continue;
    if (thumb.includes("?")) thumb = thumb.split("?")[0];

    const lead = extract.slice(0, 400);
    const ym = lead.match(/\b(19\d{2}|20[0-2]\d)\b/);
    const year = ym ? Number(ym[1]) : null;

    let language = "Hindi";
    for (const lang of ALL_LANGUAGES) {
      if (new RegExp(`\\b${lang}\\b`, "i").test(lead)) {
        language = lang;
        break;
      }
    }
    if (
      language === "Hindi" &&
      !/\bhindi\b/i.test(lead) &&
      (lead.toLowerCase().includes("american") ||
        lead.toLowerCase().includes("british") ||
        lead.toLowerCase().includes("english-language"))
    ) {
      language = "English";
    }

    let genres = ALL_GENRES.filter((g) => new RegExp(`\\b${g}\\b`, "i").test(lead));
    if (!genres.length) genres = ["Drama"];

    const lowExtract = extract.toLowerCase();
    let vibes = Object.entries(VIBE_KEYWORDS)
      .filter(([, kws]) => kws.some((kw) => lowExtract.includes(kw)))
      .map(([v]) => v);
    if (!vibes.length) {
      vibes = [
        genres.includes("Thriller") || genres.includes("Mystery")
          ? "Suspenseful"
          : genres.includes("Comedy")
          ? "Feel-Good"
          : "Emotional",
      ];
    }

    let director = null;
    const dm = lead.match(/directed (?:and written )?by ([A-Z][a-zA-Z.\- ]{2,35}?)(?:,| and|\.| starring|\n)/);
    if (dm) director = dm[1].trim();

    const cleanTitle = rawTitle.replace(/\s*\([^)]*film[^)]*\)\s*$/i, "").trim();
    let overview = extract.split("\n")[0].trim();
    if (overview.length > 320) {
      overview = overview.slice(0, 317).replace(/\s+\S*$/, "") + "...";
    }

    let score = 7.4;
    if (
      ["acclaim", "national film award", "filmfare", "blockbuster", "highest-grossing", "masterpiece", "cult"].some(
        (w) => lowExtract.includes(w)
      )
    ) {
      score = 8.2;
    } else if (lowExtract.includes("mixed reviews") || lowExtract.includes("moderate")) {
      score = 6.9;
    }

    movies.push({
      id: slugify(cleanTitle, year),
      title: cleanTitle,
      year: year || 2023,
      genres: genres.slice(0, 3),
      vibes: vibes.slice(0, 3),
      pacing: genres.includes("Action") || genres.includes("Thriller") ? "Fast" : "Medium",
      language,
      director,
      cast: [],
      base_rating: score,
      poster_url: thumb,
      wiki_url: p.fullurl || null,
      overview,
      source: "Live Internet (Wikipedia)",
    });
  }
  return movies;
}

function buildDiscoveryQueries(taste, watchHistory, mood = "") {
  const langs = taste.preferred_languages?.length
    ? taste.preferred_languages
    : ["Hindi", "Tamil", "Telugu", "Malayalam", "English"];
  const genres = taste.favorite_genres?.length ? taste.favorite_genres : ["Thriller", "Drama", "Comedy"];
  const era = taste.era_preference || "Any";

  let eraHint = "";
  if (era === "Modern (2015+)") eraHint = "2022 2023 2024";
  else if (era === "2000s-2014") eraHint = "2005 2010 2012";
  else if (era === "Classic (<2000)") eraHint = "1990 1995 classic";

  const queries = [];
  for (const lang of langs.slice(0, 3)) {
    const g = genres[queries.length % genres.length];
    if (lang === "English") {
      queries.push(`highest grossing ${g} film Academy Award ${eraHint}`.trim());
    } else if (["Tamil", "Telugu", "Malayalam", "Kannada"].includes(lang)) {
      queries.push(`${lang} ${g} film blockbuster critical acclaim ${eraHint}`.trim());
    } else {
      queries.push(`${lang} ${g} film Filmfare critical acclaim ${eraHint}`.trim());
    }
  }

  if (mood) queries.push(`${langs[0]} ${mood} film critical acclaim`);

  const liked = (watchHistory || []).filter((h) => h.reaction === "liked");
  if (liked.length) {
    const gHint = (liked[0].genres || []).slice(0, 2).join(" ");
    queries.push(`${gHint} film ${langs[0]} box office`.trim());
  }

  if (taste.bio_notes) queries.push(`${taste.bio_notes} film`);
  queries.push("National Film Award Best Feature Film Hindi Tamil Malayalam");
  return [...new Set(queries)].slice(0, 4);
}

export async function fetchAndCacheCloudMovies(
  db,
  taste,
  watchHistory,
  { mood = "", forceRefresh = false } = {}
) {
  const existingCount = await db.countCloudMovies();
  if (forceRefresh || existingCount < 24 || mood) {
    const queries = buildDiscoveryQueries(taste, watchHistory, mood);
    const settled = await Promise.allSettled(queries.map((q) => hydrateWikiSearchBatch(q, 12)));
    const discovered = [];
    for (const s of settled) {
      if (s.status === "fulfilled" && Array.isArray(s.value)) discovered.push(...s.value);
    }
    if (discovered.length) {
      await db.upsertCloudMovies(discovered);
    }
  }

  let poolMovies = await db.listCloudMovies(120);
  if (!poolMovies.length) {
    await db.upsertCloudMovies(OFFLINE_FALLBACK_MOVIES);
    poolMovies = await db.listCloudMovies(40);
  }
  return poolMovies;
}
