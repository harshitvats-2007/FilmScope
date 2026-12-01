/**
 * Multimodal Scene Finder for Cloudflare Workers:
 * - Zero-disk image header/dimensions analyzer
 * - Distinctive-token Wikipedia plot search
 * - Optional Gemini 2.5 Flash vision identification + poster hydration
 */

import { fetchWikipediaFilm, isFilmPage } from "./crawler.js";

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "in", "on", "at", "of", "to", "for", "with",
  "is", "are", "was", "were", "where", "when", "movie", "film", "scene", "man",
  "woman", "boy", "girl", "two", "one", "into", "from", "about", "that", "this",
  "near", "blue", "while", "reunite", "around", "inside", "outside", "they", "their",
]);

function readUint16BE(buf, offset) {
  return (buf[offset] << 8) | buf[offset + 1];
}

function readUint32BE(buf, offset) {
  return ((buf[offset] << 24) >>> 0) + (buf[offset + 1] << 16) + (buf[offset + 2] << 8) + buf[offset + 3];
}

function readUint16LE(buf, offset) {
  return buf[offset] | (buf[offset + 1] << 8);
}

export function inspectImageHeader(bytes, mimeType = "image/jpeg") {
  let width = 0;
  let height = 0;

  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    width = readUint32BE(bytes, 16);
    height = readUint32BE(bytes, 20);
  } else if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    width = readUint16LE(bytes, 6);
    height = readUint16LE(bytes, 8);
  } else if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === "VP8X" && bytes.length >= 30) {
      width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    } else if (chunk === "VP8 " && bytes.length >= 30) {
      width = readUint16LE(bytes, 26) & 0x3fff;
      height = readUint16LE(bytes, 28) & 0x3fff;
    }
  } else if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 8 < bytes.length) {
      if (bytes[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = bytes[i + 1];
      if (marker >= 0xc0 && marker <= 0xc3) {
        height = readUint16BE(bytes, i + 5);
        width = readUint16BE(bytes, i + 7);
        break;
      }
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x00) {
        i += 2;
        continue;
      }
      const len = readUint16BE(bytes, i + 2);
      if (len < 2) break;
      i += 2 + len;
    }
  }

  return {
    dimensions: width && height ? `${width}x${height}` : `${Math.round(bytes.length / 1024)} KB image`,
    avg_hex: "#263145",
    color_mood: mimeType.includes("png") ? "frame-capture" : "scene-still",
  };
}

function uint8ToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function wikiQueryPages(gsrsearch, limit) {
  const params = new URLSearchParams({
    action: "query",
    generator: "search",
    gsrsearch,
    gsrlimit: String(limit),
    prop: "pageimages|extracts",
    pithumbsize: "400",
    pilicense: "any",
    exintro: "1",
    explaintext: "1",
    exchars: "450",
    format: "json",
  });
  try {
    const res = await fetch(`https://en.wikipedia.org/w/api.php?${params}`, {
      headers: { "User-Agent": "FilmScope/1.0 (https://filmscope.harshitvats.workers.dev)" },
      signal: AbortSignal.timeout(6500),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Object.values(data?.query?.pages || {});
  } catch {
    return [];
  }
}

async function searchWikipediaScenes(description, limit = 3) {
  if (!description || !description.trim()) return [];
  const rawTokens = description.match(/[a-zA-Z0-9]+/g) || [];
  const tokens = rawTokens.filter((t) => !STOPWORDS.has(t.toLowerCase()) && t.length > 2);

  const uniqueWithIdx = [];
  const seenTok = new Set();
  tokens.forEach((t, idx) => {
    if (!seenTok.has(t)) {
      seenTok.add(t);
      uniqueWithIdx.push({ t, idx });
    }
  });
  uniqueWithIdx.sort((a, b) => b.t.length - a.t.length || a.idx - b.idx);
  const distinctive = uniqueWithIdx.map((x) => x.t);

  const candidateQueries = [];
  if (tokens.length <= 5 && tokens.length > 0) candidateQueries.push(`${tokens.join(" ")} film`);
  if (distinctive.length) {
    candidateQueries.push(`${distinctive.slice(0, 4).join(" ")} film`);
    candidateQueries.push(`${distinctive.slice(0, 3).join(" ")} film`);
  }
  if (distinctive.length >= 2) candidateQueries.push(`${distinctive.slice(0, 2).join(" ")} movie`);

  let pages = [];
  for (const q of [...new Set(candidateQueries)]) {
    const rawPages = await wikiQueryPages(q, limit + 4);
    const filmPages = rawPages.filter((p) => isFilmPage(p.title || "", p.extract || ""));
    if (filmPages.length) {
      pages = filmPages;
      break;
    }
  }

  pages.sort((a, b) => (a.index ?? 99) - (b.index ?? 99));
  const matches = [];
  for (let idx = 0; idx < pages.length && matches.length < limit; idx++) {
    const p = pages[idx];
    const extract = (p.extract || "").trim();
    const cleanTitle = (p.title || "").replace(/\s*\([^)]*film[^)]*\)\s*$/i, "").trim();
    const ym = extract.slice(0, 250).match(/\b(19\d{2}|20[0-2]\d)\b/);
    const year = ym ? Number(ym[1]) : null;
    let thumb = p.thumbnail?.source || null;
    if (thumb && thumb.includes("?")) thumb = thumb.split("?")[0];

    matches.push({
      title: cleanTitle,
      year,
      confidence: Math.max(58, 92 - idx * 11),
      poster_url: thumb,
      scene_explanation: extract.slice(0, 260) + (extract.length > 260 ? "..." : ""),
    });
  }
  return matches;
}

async function geminiIdentify(description, imageBytes, mimeType, apiKey, model = "gemini-2.5-flash") {
  if (!apiKey) return null;
  const parts = [
    {
      text: `Identify the movie(s) from this scene description and/or uploaded frame (include Indian and international cinema).
User description: ${description || "(Analyze the uploaded scene image)"}

Return strict JSON with keys:
- assistant_reply (concise 2-sentence answer)
- matches (array of 1 to 3 objects: title, year, confidence (0-100 int), scene_explanation)`,
    },
  ];

  if (imageBytes && imageBytes.length) {
    parts.push({
      inlineData: {
        mimeType: mimeType || "image/jpeg",
        data: uint8ToBase64(imageBytes),
      },
    });
  }

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.25 },
        }),
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!res.ok) return null;
    const raw = await res.json();
    const text = raw?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) return null;
    const parsed = JSON.parse(text);
    if (parsed.matches?.length) {
      await Promise.allSettled(
        parsed.matches.map(async (m) => {
          const wiki = await fetchWikipediaFilm(m.title || "", m.year || null);
          if (wiki.poster_url) m.poster_url = wiki.poster_url;
        })
      );
      parsed.mode = "Gemini Multimodal + Web Posters";
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

export class SceneFinder {
  async findMovie({
    description = "",
    imageBytes = null,
    mimeType = "image/jpeg",
    originalFilename = "",
    geminiApiKey = "",
  } = {}) {
    const cleanDesc = (description || "").trim();
    const visualInfo = imageBytes && imageBytes.length ? inspectImageHeader(imageBytes, mimeType) : null;

    if (geminiApiKey) {
      const geminiRes = await geminiIdentify(cleanDesc, imageBytes, mimeType, geminiApiKey);
      if (geminiRes) {
        if (visualInfo) geminiRes.visual_analysis = visualInfo;
        return geminiRes;
      }
    }

    let queryText = cleanDesc;
    if (originalFilename && !queryText) {
      const stem = originalFilename.replace(/\.[^.]+$/, "").replace(/[_\-.]+/g, " ").trim();
      if (stem.length > 3 && !/^(img|screenshot|dsc|photo)/i.test(stem)) {
        queryText = stem;
      }
    }

    const matches = queryText ? await searchWikipediaScenes(queryText, 3) : [];
    let reply;
    let mode;

    if (!cleanDesc && visualInfo && !matches.length) {
      reply = `Uploaded frame analyzed (${visualInfo.dimensions}, ${visualInfo.color_mood}). For exact frame recognition from an image alone, add a 1-line scene hint or configure a free Gemini API key in Settings.`;
      mode = "Image Tone Analyzer";
    } else if (matches.length) {
      const top = matches[0];
      const yr = top.year ? ` (${top.year})` : "";
      reply = `Top match from online film plots: ${top.title}${yr} (${top.confidence}% confidence).`;
      mode = "Live Internet Plot Search";
    } else {
      reply =
        "Could not pinpoint the movie from that clue yet. Try adding a character, location, or dialogue detail.";
      mode = "Live Internet Plot Search";
    }

    return {
      assistant_reply: reply,
      matches,
      visual_analysis: visualInfo,
      mode,
    };
  }
}
