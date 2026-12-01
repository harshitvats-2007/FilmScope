/**
 * Movie review sentiment analyzer & vibe classifier (NLP + optional Gemini REST API).
 */

export const POSITIVE_WORDS = {
  masterpiece: 2.0,
  brilliant: 1.7,
  phenomenal: 1.8,
  stunning: 1.6,
  breathtaking: 1.7,
  gripping: 1.4,
  compelling: 1.3,
  incredible: 1.5,
  amazing: 1.4,
  excellent: 1.5,
  great: 1.2,
  good: 0.9,
  entertaining: 1.1,
  smart: 1.1,
  emotional: 1.0,
  heartwarming: 1.3,
  thrilling: 1.3,
  iconic: 1.5,
  unforgettable: 1.6,
  acclaimed: 1.4,
  "must-watch": 1.6,
  fresh: 1.0,
  loved: 1.3,
  engaging: 1.2,
  powerful: 1.3,
  clever: 1.2,
  triumph: 1.5,
  solid: 0.9,
  fun: 1.0,
  superb: 1.6,
  riveting: 1.5,
  blockbuster: 1.1,
  worth: 0.8,
  inspires: 1.3,
  moving: 1.2,
};

export const NEGATIVE_WORDS = {
  boring: -1.5,
  terrible: -1.8,
  awful: -1.8,
  bad: -1.2,
  weak: -1.1,
  predictable: -1.0,
  slow: -0.7,
  confusing: -0.9,
  disappointing: -1.4,
  overrated: -1.2,
  mess: -1.5,
  cliche: -1.1,
  poor: -1.3,
  flat: -1.0,
  dull: -1.4,
  tedious: -1.4,
  waste: -1.6,
  flawed: -0.9,
  bloated: -1.0,
  forgettable: -1.3,
  horrible: -1.8,
  mediocre: -1.1,
  drag: -1.1,
  loud: -0.7,
};

const NEGATIONS = new Set([
  "not",
  "no",
  "never",
  "hardly",
  "barely",
  "neither",
  "isnt",
  "wasnt",
  "dont",
  "didnt",
]);

export const VIBE_KEYWORDS = {
  "Mind-Bending": ["mind-bending", "twist", "nonlinear", "paradox", "reality", "puzzle", "complex", "cerebral"],
  Suspenseful: ["suspense", "tense", "thrilling", "mystery", "gripping", "chilling", "edge-of-the-seat"],
  Emotional: ["emotional", "cry", "tears", "moving", "heartbreaking", "touching", "poignant", "struggle", "inspiring"],
  "Feel-Good": ["feel-good", "uplifting", "joyful", "inspiring", "charming", "delightful", "wholesome", "sleeper hit"],
  "Visually Rich": ["visual", "cinematography", "gorgeous", "stunning", "spectacle", "folklore", "epic"],
  Dark: ["dark", "grim", "bleak", "sinister", "haunting", "disturbing", "noir", "revenge"],
  Funny: ["funny", "hilarious", "laugh", "comedy", "satire", "wit", "humor"],
  "Mass / Entertainer": ["mass", "blockbuster", "action-packed", "swag", "crowd-pleaser", "commercial", "high-octane"],
  "Thought-Provoking": ["thought-provoking", "social", "themes", "satire", "realistic", "hard-hitting"],
  Heartwarming: ["heartwarming", "family", "friendship", "bond", "warm", "sweet"],
  Gritty: ["gritty", "raw", "brutal", "realistic", "crime", "underworld"],
  Romantic: ["romance", "love story", "romantic", "couple", "passion"],
};

export function extractExplicitScores(texts) {
  const scores = [];
  const combined = texts.join(" ");

  for (const m of combined.matchAll(/\b(\d+(?:\.\d+)?)\s*\/\s*10\b/g)) {
    const val = parseFloat(m[1]);
    if (val >= 1.0 && val <= 10.0) scores.push(val);
  }
  for (const m of combined.matchAll(/\b(\d+(?:\.\d+)?)\s*\/\s*5\b/g)) {
    const val = parseFloat(m[1]);
    if (val >= 0.5 && val <= 5.0) scores.push(val * 2.0);
  }
  for (const m of combined.matchAll(/\b(\d{2,3})\s*%/g)) {
    const pct = parseFloat(m[1]);
    if (pct >= 10.0 && pct <= 100.0) {
      scores.push(Math.round((3.5 + (pct / 100.0) * 6.0) * 100) / 100);
    }
  }
  return scores;
}

export function scoreTextSentiment(text) {
  const tokens = (text || "").toLowerCase().match(/[a-z-]+/g) || [];
  let score = 0.0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    let weight = POSITIVE_WORDS[tok] ?? NEGATIVE_WORDS[tok];
    if (weight === undefined) continue;
    const window = tokens.slice(Math.max(0, i - 2), i);
    if (window.some((w) => NEGATIONS.has(w))) {
      weight = -weight * 0.75;
    }
    score += weight;
  }
  return score;
}

function inferVibesAndType(dossier) {
  const genres = dossier.genres?.length ? dossier.genres : ["Drama"];
  const language = dossier.language || "";
  const existingVibes = [...(dossier.vibes || [])];
  const corpus = [
    dossier.overview || "",
    dossier.wiki_summary || "",
    ...(dossier.review_snippets || []).map((s) => `${s.snippet || ""} ${s.title || ""}`),
  ]
    .join(" ")
    .toLowerCase();

  for (const [vibe, kws] of Object.entries(VIBE_KEYWORDS)) {
    if (!existingVibes.includes(vibe) && kws.some((kw) => corpus.includes(kw))) {
      existingVibes.push(vibe);
    }
  }

  if (!existingVibes.length) {
    if (genres.includes("Comedy")) existingVibes.push("Funny", "Feel-Good");
    else if (genres.includes("Horror") || genres.includes("Thriller")) existingVibes.push("Suspenseful", "Dark");
    else existingVibes.push("Emotional", "Thought-Provoking");
  }

  const genreLabel = genres.slice(0, 2).join(" / ");
  const langPrefix = language && language !== "International" ? `${language} ` : "";
  return [`${existingVibes[0]} ${langPrefix}${genreLabel}`.trim(), existingVibes.slice(0, 4)];
}

function extractProsCons(snippets, title) {
  const pros = [];
  const cons = [];
  for (const item of snippets) {
    const text = item.snippet || item.title || "";
    const sentences = text.split(/(?<=[.!?])\s+|\s+-\s+/);
    for (const sent of sentences) {
      const s = sent.trim();
      if (s.length < 24 || s.length > 200) continue;
      const pol = scoreTextSentiment(s);
      if (pol >= 1.0 && pros.length < 3 && !pros.includes(s)) pros.push(s);
      else if (pol <= -0.8 && cons.length < 2 && !cons.includes(s)) cons.push(s);
    }
  }
  if (!pros.length) {
    pros.push(`Critics and viewers note ${title}'s engaging performances and storytelling.`);
  }
  if (!cons.length) {
    cons.push("Pacing or genre tone may appeal most to fans of this style.");
  }
  return [pros, cons];
}

async function analyzeWithGemini(dossier, apiKey, model = "gemini-2.5-flash") {
  if (!apiKey) return null;
  const snippetsText = (dossier.review_snippets || [])
    .slice(0, 8)
    .map((s) => `- [${s.source}]: ${s.title} — ${s.snippet}`)
    .join("\n");

  const prompt = `Analyze internet reviews for this movie (with context for Indian & global audiences).
Movie: ${dossier.title} (${dossier.year || "Unknown Year"})
Language: ${dossier.language}
Genres: ${(dossier.genres || []).join(", ")}
Overview: ${dossier.overview}

Review Snippets:
${snippetsText || "Use established film reception knowledge."}

Return strict JSON with keys:
- ai_rating (float 1.0 to 10.0)
- basic_type (concise label like "Suspenseful Hindi Crime Thriller")
- vibes (array of 3 mood tags)
- pacing ("Fast", "Medium", or "Slow-Burn")
- sentiment_breakdown (object with integer percentages positive, mixed, negative summing to 100)
- pros (array of 2-3 concise bullet strings)
- cons (array of 1-2 concise bullet strings)
- verdict (2-sentence summary of audience & critic consensus)`;

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.3 },
        }),
        signal: AbortSignal.timeout(7000),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) return null;
    const parsed = JSON.parse(rawText);
    if ("ai_rating" in parsed && "basic_type" in parsed) {
      parsed.analysis_mode = "Gemini + Live Web";
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

export async function analyzeMovieReviews(dossier, geminiApiKey = "") {
  const aiResult = await analyzeWithGemini(dossier, geminiApiKey);
  if (aiResult) {
    return { ...dossier, ...aiResult };
  }

  const snippets = dossier.review_snippets || [];
  const snippetTexts = snippets.map((s) => `${s.title || ""} ${s.snippet || ""}`);

  const explicitScores = extractExplicitScores(snippetTexts);
  if (dossier.imdb_rating) {
    const val = parseFloat(dossier.imdb_rating);
    if (!Number.isNaN(val)) explicitScores.push(val);
  }
  if (dossier.base_rating) {
    explicitScores.push(Number(dossier.base_rating));
  }

  const sentiments = snippetTexts.map(scoreTextSentiment);
  const posCount = sentiments.filter((s) => s > 0.5).length;
  const negCount = sentiments.filter((s) => s < -0.5).length;

  let rawAvg = 7.4;
  if (explicitScores.length) {
    rawAvg = explicitScores.reduce((a, b) => a + b, 0) / explicitScores.length;
  } else if (sentiments.length) {
    const avgPol = sentiments.reduce((a, b) => a + b, 0) / sentiments.length;
    rawAvg = 7.3 + Math.max(-2.2, Math.min(1.7, avgPol * 0.55));
  }

  const aiRating = Math.round(Math.max(1.0, Math.min(9.8, rawAvg)) * 10) / 10;

  let positivePct, negativePct, mixedPct;
  if (sentiments.length > 0) {
    positivePct = Math.round((posCount / sentiments.length) * 100);
    negativePct = Math.round((negCount / sentiments.length) * 100);
    mixedPct = Math.max(0, 100 - positivePct - negativePct);
    if (positivePct === 0 && aiRating >= 7.0) {
      positivePct = 72;
      mixedPct = 22;
      negativePct = 6;
    }
  } else {
    positivePct = Math.min(92, Math.max(45, Math.round(aiRating * 9.5)));
    negativePct = Math.max(4, Math.round((10 - aiRating) * 4));
    mixedPct = Math.max(0, 100 - positivePct - negativePct);
  }

  const [basicType, vibes] = inferVibesAndType(dossier);
  const [pros, cons] = extractProsCons(snippets, dossier.title || "this film");
  const verdict = `Based on ${snippets.length || "available"} online sources, ${dossier.title} holds an estimated ${aiRating}/10 as a ${basicType.toLowerCase()}.`;

  return {
    ...dossier,
    ai_rating: aiRating,
    basic_type: basicType,
    vibes,
    sentiment_breakdown: { positive: positivePct, mixed: mixedPct, negative: negativePct },
    pros,
    cons,
    verdict,
    analysis_mode: "Web Review NLP",
  };
}
