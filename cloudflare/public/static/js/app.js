const state = {
  genres: [],
  vibes: [],
  languages: [],
  taste: null,
  watchHistory: [],
  recommendations: [],
  latestReleases: [],
  tasteDna: null,
  selectedMood: "",
  selectedLang: "",
  latestMode: "all",
  latestYear: "all",
  lastAnalyzed: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(msg) {
  const toast = $("#toast");
  toast.textContent = msg;
  toast.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add("hidden"), 2600);
}

function switchTab(tabName) {
  $$(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tabName));
  $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tabName}`));
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}

function posterImgHtml(posterUrl, title, year) {
  const fallback = `<div class="poster-placeholder"><strong>${escapeHtml(title)}</strong><span class="subtext">${escapeHtml(year || "")}</span></div>`;
  if (!posterUrl) return fallback;
  return `<img src="${escapeHtml(posterUrl)}" alt="${escapeHtml(title)}" referrerpolicy="no-referrer" loading="lazy" onerror="this.outerHTML='<div class=\\'poster-placeholder\\'><strong>${escapeHtml(title).replace(/'/g, "")}</strong><span class=\\'subtext\\'>${escapeHtml(year || "")}</span></div>'" />`;
}

async function bootstrap() {
  const data = await apiJson("/api/bootstrap");
  state.genres = data.genres;
  state.vibes = data.vibes;
  state.languages = data.languages;
  state.taste = data.taste;
  state.watchHistory = data.watch_history;
  state.recommendations = data.recommendations;
  state.latestReleases = data.latest_releases || [];
  state.tasteDna = data.taste_dna;

  $("#cloudCountLabel").textContent = `${data.cloud_count} movies indexed`;
  renderTasteForm();
  renderTasteDna();
  renderWatchHistory();
  renderRecommendations();
  renderLatestReleases(state.latestReleases.slice(0, 8), "#latestPreviewGrid");
  renderLatestReleases(state.latestReleases, "#latestGrid");
}

/* ---------------- LIVE AUTOCOMPLETE ---------------- */

let suggestTimer = null;
async function fetchSuggestions(query) {
  const box = $("#suggestBox");
  if (query.trim().length < 2) {
    box.classList.add("hidden");
    return;
  }
  try {
    const data = await apiJson(`/api/search/suggest?q=${encodeURIComponent(query)}`);
    const items = data.suggestions || [];
    if (!items.length) {
      box.classList.add("hidden");
      return;
    }
    box.innerHTML = items
      .map(
        (s) => `
        <button type="button" class="suggest-item" data-title="${escapeHtml(s.title)}">
          <span><strong>${escapeHtml(s.title)}</strong> ${s.year ? `(${s.year})` : ""}</span>
          <span class="subtext">${escapeHtml((s.cast || []).slice(0, 2).join(", "))}</span>
        </button>`
      )
      .join("");
    box.classList.remove("hidden");
    box.querySelectorAll(".suggest-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        box.classList.add("hidden");
        analyzeMovie(btn.dataset.title);
      });
    });
  } catch {
    box.classList.add("hidden");
  }
}

/* ---------------- TAB 1: SEARCH & REVIEWS ---------------- */

async function analyzeMovie(query, refresh = false) {
  if (!query.trim()) return;
  switchTab("discover");
  $("#movieSearchInput").value = query;
  $("#suggestBox").classList.add("hidden");
  $("#analysisLoader").classList.remove("hidden");
  $("#analysisResult").classList.add("hidden");
  $("#analyzeBtn").disabled = true;

  try {
    const data = await apiJson(`/api/movie/analyze?q=${encodeURIComponent(query)}&refresh=${refresh ? 1 : 0}`);
    state.lastAnalyzed = data;
    renderAnalysisResult(data);
    document.title = `${data.title || query} Reviews & Where to Watch — FilmScope`;
    try {
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.delete("tab");
      nextUrl.searchParams.set("q", data.title || query);
      window.history.replaceState({}, "", nextUrl.pathname + nextUrl.search);
    } catch {}
  } catch (err) {
    showToast(err.message);
  } finally {
    $("#analysisLoader").classList.add("hidden");
    $("#analyzeBtn").disabled = false;
  }
}
window.analyzeMovie = analyzeMovie;

function renderWhereToWatchHtml(wtw) {
  if (!wtw) return `<p class="subtext">Streaming availability not checked yet.</p>`;
  const stream = wtw.stream || [];
  const theatres = wtw.theatres || [];
  const rentBuy = wtw.rent_buy || [];
  const pill = (o) => {
    const meta = [o.type, o.price].filter(Boolean).join(" • ");
    return `<a class="ott-pill" href="${escapeHtml(o.url || wtw.justwatch_url)}" target="_blank" rel="noopener noreferrer">
      <span>${escapeHtml(o.provider)}</span>
      <span class="ott-type">${escapeHtml(meta)}</span>
    </a>`;
  };

  let body = "";
  if (stream.length) {
    body += `<div style="margin-bottom:8px"><div class="subtext" style="font-size:0.76rem;margin-bottom:5px">Streaming / Free (India)</div><div class="ott-row">${stream.map(pill).join("")}</div></div>`;
  }
  if (theatres.length) {
    body += `<div style="margin-bottom:8px"><div class="subtext" style="font-size:0.76rem;margin-bottom:5px">In Theatres / Tickets</div><div class="ott-row">${theatres.map(pill).join("")}</div></div>`;
  }
  if (rentBuy.length) {
    body += `<div><div class="subtext" style="font-size:0.76rem;margin-bottom:5px">Rent or Buy</div><div class="ott-row">${rentBuy.map(pill).join("")}</div></div>`;
  }
  if (!stream.length && !theatres.length && !rentBuy.length) {
    body = `<p class="subtext">No active Indian OTT stream listed right now. Check <a href="${escapeHtml(wtw.justwatch_url)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">JustWatch India</a>.</p>`;
  }

  return `
    <div class="watch-box">
      <div class="watch-box-head">
        <strong>Where to Watch (India)</strong>
        <a href="${escapeHtml(wtw.justwatch_url)}" target="_blank" rel="noopener noreferrer">View on JustWatch</a>
      </div>
      ${body}
    </div>`;
}

function renderLatestReleases(list, targetSelector) {
  const grid = $(targetSelector);
  if (!grid) return;
  if (!list || !list.length) {
    grid.innerHTML = `<div class="panel"><p class="subtext">No releases loaded for this filter. Click Refresh to fetch live.</p></div>`;
    return;
  }
  grid.innerHTML = list
    .map((m) => {
      const platformLine = (m.platforms && m.platforms.length)
        ? m.platforms.join(", ")
        : (m.in_theatres ? "In Theatres" : "Check Where to Watch");
      return `
      <article class="poster-card">
        <div class="card-poster-wrap" onclick="analyzeMovie('${escapeHtml(m.title).replace(/'/g, "\\'")}')">
          ${posterImgHtml(m.poster_url, m.title, m.year)}
          <div class="card-badges">
            <span class="badge-dark">${escapeHtml(m.status_label || "New")}</span>
            ${m.imdb_score ? `<span class="badge-amber">${m.imdb_score}</span>` : ""}
          </div>
        </div>
        <div class="card-body">
          <h3 class="card-title">${escapeHtml(m.title)}</h3>
          <div class="card-meta">${escapeHtml(m.year || "")} • ${escapeHtml((m.genres || []).slice(0, 2).join(", "))}</div>
          <div class="card-reason">${escapeHtml(platformLine)}</div>
          <div class="card-actions">
            <button class="btn btn-primary btn-sm" style="flex:1" onclick="analyzeMovie('${escapeHtml(m.title).replace(/'/g, "\\'")}')">Reviews</button>
            <button class="btn btn-outline btn-sm" onclick="openWhereToWatch('${escapeHtml(m.title).replace(/'/g, "\\'")}', '${escapeHtml(m.year || "")}')">Watch</button>
          </div>
        </div>
      </article>`;
    })
    .join("");
}

async function loadLatestReleases() {
  const btn = $("#refreshLatestBtn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Loading...";
  }
  try {
    const data = await apiJson(
      `/api/latest-releases?mode=${encodeURIComponent(state.latestMode)}&year=${encodeURIComponent(state.latestYear)}`
    );
    state.latestReleases = data.releases || [];
    renderLatestReleases(state.latestReleases, "#latestGrid");
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Refresh";
    }
  }
}

window.openWhereToWatch = async function (title, year) {
  $("#watchModalTitle").textContent = `Where to Watch: ${title}${year ? ` (${year})` : ""}`;
  $("#watchModalBody").innerHTML = `<div class="subtext">Checking Indian OTT platforms (Netflix, Prime, JioHotstar, ZEE5, SonyLIV)...</div>`;
  $("#watchModal").classList.remove("hidden");
  try {
    const data = await apiJson(`/api/where-to-watch?q=${encodeURIComponent(title)}&year=${encodeURIComponent(year || "")}`);
    $("#watchModalBody").innerHTML = renderWhereToWatchHtml(data.where_to_watch);
  } catch (err) {
    $("#watchModalBody").innerHTML = `<p class="subtext">${escapeHtml(err.message)}</p>`;
  }
};

function renderAnalysisResult(m) {
  const sent = m.sentiment_breakdown || { positive: 70, mixed: 20, negative: 10 };
  const snippetsHtml = (m.review_snippets || []).length
    ? m.review_snippets
        .map(
          (s) => `
          <div class="snippet-card">
            <a href="${escapeHtml(s.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(s.source)}</a>
            <p>${escapeHtml(s.snippet)}</p>
          </div>`
        )
        .join("")
    : `<p class="subtext">No external review links returned for this title.</p>`;

  const hist = m.history_state;
  const histNote = hist ? `<span class="tag">Saved: ${escapeHtml(hist.status)} (${escapeHtml(hist.reaction)})</span>` : "";

  $("#analysisResult").innerHTML = `
    <div class="analysis-card">
      <div class="poster-frame">
        ${posterImgHtml(m.poster_url, m.title, m.year)}
      </div>

      <div>
        <div class="score-row">
          <div class="score-box">
            <strong>${escapeHtml(m.ai_rating)}</strong>
            <span>/ 10</span>
          </div>
          <div>
            <h2 style="margin:0">${escapeHtml(m.title)} ${m.year ? `(${escapeHtml(m.year)})` : ""}</h2>
            <div style="margin-top:6px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <span class="type-tag">${escapeHtml(m.basic_type)}</span>
              <span class="subtext">${escapeHtml(m.analysis_mode || "")}</span>
              ${histNote}
            </div>
          </div>
        </div>

        <p style="margin:10px 0;color:#d6dae2">${escapeHtml(m.overview)}</p>

        <div class="tag-row">
          ${(m.genres || []).map((g) => `<span class="tag">${escapeHtml(g)}</span>`).join("")}
          ${(m.vibes || []).map((v) => `<span class="tag">${escapeHtml(v)}</span>`).join("")}
          ${m.language ? `<span class="tag">${escapeHtml(m.language)}</span>` : ""}
          ${m.director ? `<span class="tag">Dir. ${escapeHtml(m.director)}</span>` : ""}
          ${m.imdb_rating ? `<span class="tag">IMDb ${escapeHtml(m.imdb_rating)}</span>` : ""}
        </div>

        <div style="margin-top:12px">
          <div style="display:flex;justify-content:space-between;font-size:0.79rem">
            <span>Review Sentiment</span>
            <span class="subtext">${sent.positive}% Positive • ${sent.mixed}% Mixed • ${sent.negative}% Negative</span>
          </div>
          <div class="sentiment-bar">
            <div class="sent-pos" style="width:${sent.positive}%"></div>
            <div class="sent-mix" style="width:${sent.mixed}%"></div>
            <div class="sent-neg" style="width:${sent.negative}%"></div>
          </div>
        </div>

        <p style="margin:10px 0;font-size:0.88rem">${escapeHtml(m.verdict)}</p>

        ${renderWhereToWatchHtml(m.where_to_watch)}

        <div class="two-box">
          <div class="note-box">
            <h4>What Reviewers Liked</h4>
            <ul>${(m.pros || []).map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>
          </div>
          <div class="note-box">
            <h4>Critiques</h4>
            <ul>${(m.cons || []).map((c) => `<li>${escapeHtml(c)}</li>`).join("")}</ul>
          </div>
        </div>

        <div class="actions-row" style="margin:12px 0">
          <button class="btn btn-outline btn-sm" onclick="logHistoryFromAnalysis('watched','liked')">Watched &amp; Liked</button>
          <button class="btn btn-outline btn-sm" onclick="logHistoryFromAnalysis('watched','disliked')">Disliked</button>
          <button class="btn btn-outline btn-sm" onclick="logHistoryFromAnalysis('watchlist','neutral')">Add to Watchlist</button>
          <button class="btn btn-outline btn-sm" onclick="analyzeMovie('${escapeHtml(m.title).replace(/'/g, "\\'")}', true)">Refresh Reviews</button>
        </div>

        <details open>
          <summary style="cursor:pointer;font-weight:600;font-size:0.86rem;margin-top:8px">
            Sources (${(m.sources_used || []).join(", ")})
          </summary>
          <div class="snippets-grid">${snippetsHtml}</div>
        </details>
      </div>
    </div>
  `;
  $("#analysisResult").classList.remove("hidden");
}

window.logHistoryFromAnalysis = async function (status, reaction) {
  const m = state.lastAnalyzed;
  if (!m) return;
  await updateWatchHistory({
    movie_id: m.movie_id,
    title: m.title,
    year: m.year,
    genres: m.genres,
    vibes: m.vibes,
    poster_url: m.poster_url,
    status,
    reaction,
  });
  m.history_state = { status, reaction };
  renderAnalysisResult(m);
};

/* ---------------- TAB 2: RECOMMENDATIONS ---------------- */

async function refreshRecommendations(forceCloudRefresh = false) {
  const exclude = $("#excludeWatchedToggle").checked ? "true" : "false";
  const btn = $("#refreshCloudBtn");
  if (forceCloudRefresh) {
    btn.disabled = true;
    btn.textContent = "Fetching...";
  }
  try {
    const data = await apiJson(
      `/api/recommendations?mood=${encodeURIComponent(state.selectedMood)}&language=${encodeURIComponent(state.selectedLang)}&exclude_watched=${exclude}&refresh=${forceCloudRefresh ? 1 : 0}`
    );
    state.recommendations = data.recommendations;
    state.tasteDna = data.taste_dna;
    $("#cloudCountLabel").textContent = `${data.cloud_count} movies indexed`;
    renderRecommendations();
    renderTasteDna();
  } finally {
    if (forceCloudRefresh) {
      btn.disabled = false;
      btn.textContent = "Fetch More Online";
    }
  }
}

function renderRecommendations() {
  const grid = $("#recommendationsGrid");
  if (!state.recommendations.length) {
    grid.innerHTML = `<div class="panel"><p class="subtext">No matching movies in current filter. Click "Fetch More Online" or clear filters.</p></div>`;
    return;
  }

  grid.innerHTML = state.recommendations
    .map((m) => `
      <article class="poster-card">
        <div class="card-poster-wrap" onclick="analyzeMovie('${escapeHtml(m.title).replace(/'/g, "\\'")}')">
          ${posterImgHtml(m.poster_url, m.title, m.year)}
          <div class="card-badges">
            <span class="badge-dark">${m.match_score}% match</span>
            <span class="badge-amber">${m.base_rating || "7.5"}</span>
          </div>
        </div>
        <div class="card-body">
          <h3 class="card-title">${escapeHtml(m.title)}</h3>
          <div class="card-meta">${escapeHtml(m.year || "")} • ${escapeHtml(m.language || "")} • ${escapeHtml((m.genres || []).slice(0, 2).join(", "))}</div>
          <div class="card-reason">${escapeHtml((m.reasons || []).join(" • "))}</div>
          <div class="card-actions">
            <button class="btn btn-primary btn-sm" style="flex:1" onclick="analyzeMovie('${escapeHtml(m.title).replace(/'/g, "\\'")}')">Reviews</button>
            <button class="btn btn-outline btn-sm" title="Where to Watch in India" onclick="openWhereToWatch('${escapeHtml(m.title).replace(/'/g, "\\'")}', '${escapeHtml(m.year || "")}')">Watch</button>
            <button class="btn btn-outline btn-sm" title="Watched & Liked" onclick="quickReact('${escapeHtml(m.id)}', 'watched', 'liked')">Like</button>
            <button class="btn btn-outline btn-sm" title="Dislike" onclick="quickReact('${escapeHtml(m.id)}', 'watched', 'disliked')">Skip</button>
          </div>
        </div>
      </article>`)
    .join("");
}

window.quickReact = async function (movieId, status, reaction) {
  const movie = state.recommendations.find((r) => r.id === movieId);
  await updateWatchHistory({
    movie_id: movieId,
    title: movie ? movie.title : movieId,
    year: movie ? movie.year : null,
    genres: movie ? movie.genres : [],
    vibes: movie ? movie.vibes : [],
    poster_url: movie ? movie.poster_url : null,
    status,
    reaction,
  });
};

/* ---------------- TAB 3: TASTE & HISTORY ---------------- */

function renderPillPicker(containerSelector, items, selectedItems) {
  const selected = new Set(selectedItems || []);
  $(containerSelector).innerHTML = items
    .map(
      (item) =>
        `<button type="button" class="pick-pill ${selected.has(item) ? "selected" : ""}" data-value="${escapeHtml(item)}">${escapeHtml(item)}</button>`
    )
    .join("");
  $(containerSelector)
    .querySelectorAll(".pick-pill")
    .forEach((btn) => btn.addEventListener("click", () => btn.classList.toggle("selected")));
}

function getSelectedPills(containerSelector) {
  return Array.from($(containerSelector).querySelectorAll(".pick-pill.selected")).map((el) => el.dataset.value);
}

function renderTasteForm() {
  const t = state.taste;
  renderPillPicker("#tasteLangPicker", state.languages, t.preferred_languages);
  renderPillPicker("#tasteGenresPicker", state.genres, t.favorite_genres);
  renderPillPicker("#tasteVibesPicker", state.vibes, t.preferred_vibes);
  $("#pacingSelect").value = t.preferred_pacing || "Any";
  $("#eraSelect").value = t.era_preference || "Any";
  $("#minRatingRange").value = t.min_rating || 7.0;
  $("#minRatingVal").textContent = Number(t.min_rating || 7.0).toFixed(1);
  $("#bioNotesInput").value = t.bio_notes || "";
}

async function saveTasteProfile() {
  const btn = $("#saveTasteBtn");
  btn.disabled = true;
  btn.textContent = "Updating...";
  try {
    const payload = {
      preferred_languages: getSelectedPills("#tasteLangPicker"),
      favorite_genres: getSelectedPills("#tasteGenresPicker"),
      preferred_vibes: getSelectedPills("#tasteVibesPicker"),
      preferred_pacing: $("#pacingSelect").value,
      era_preference: $("#eraSelect").value,
      min_rating: parseFloat($("#minRatingRange").value),
      bio_notes: $("#bioNotesInput").value.trim(),
    };
    const data = await apiJson("/api/taste", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    state.taste = data.taste;
    state.recommendations = data.recommendations;
    state.tasteDna = data.taste_dna;
    $("#cloudCountLabel").textContent = `${data.cloud_count} movies indexed`;
    renderTasteDna();
    renderRecommendations();
    $("#tasteSaveStatus").textContent = "Saved";
    showToast("Preferences updated and new movies fetched.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save Preferences";
  }
}

function renderTasteDna() {
  const dna = state.tasteDna;
  if (!dna) return;
  const stats = dna.stats || { watched: 0, liked: 0, watchlist: 0 };
  $("#dnaStatsLabel").textContent = `${stats.watched} watched • ${stats.liked} liked • ${stats.watchlist} watchlist`;

  const items = [...(dna.top_genres || []), ...(dna.top_vibes || []).slice(0, 3)];
  const maxScore = Math.max(1, ...items.map((i) => i.score));
  $("#tasteDnaContainer").innerHTML = items.length
    ? items
        .map(
          (i) => `
          <div class="dna-row">
            <span>${escapeHtml(i.name)}</span>
            <div class="dna-track"><div class="dna-fill" style="width:${Math.round((i.score / maxScore) * 100)}%"></div></div>
            <span class="subtext">${i.score}</span>
          </div>`
        )
        .join("")
    : `<p class="subtext">Select genres and log movies to build your profile.</p>`;
}

async function updateWatchHistory(payload) {
  const data = await apiJson("/api/history", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  state.watchHistory = data.watch_history;
  state.recommendations = data.recommendations;
  state.tasteDna = data.taste_dna;
  renderWatchHistory();
  renderTasteDna();
  renderRecommendations();
  showToast(`Saved "${payload.title}" to watch history.`);
}

window.deleteHistoryItem = async function (movieId) {
  const data = await apiJson(`/api/history/${encodeURIComponent(movieId)}`, { method: "DELETE" });
  state.watchHistory = data.watch_history;
  state.recommendations = data.recommendations;
  state.tasteDna = data.taste_dna;
  renderWatchHistory();
  renderTasteDna();
  renderRecommendations();
};

function renderWatchHistory() {
  const list = $("#watchHistoryList");
  if (!state.watchHistory.length) {
    list.innerHTML = `<p class="subtext">No movies logged yet.</p>`;
    return;
  }
  list.innerHTML = state.watchHistory
    .map((item) => {
      const label = item.status === "watchlist" ? "Watchlist" : item.reaction === "liked" ? "Liked" : "Disliked";
      return `
      <div class="history-item">
        <div>
          <strong style="font-size:0.86rem">${escapeHtml(item.title)} ${item.year ? `(${item.year})` : ""}</strong>
          <div class="subtext" style="font-size:0.76rem">${label} • ${escapeHtml((item.genres || []).join(", "))}</div>
        </div>
        <div style="display:flex;gap:6px">
          <button class="btn btn-outline btn-sm" onclick="analyzeMovie('${escapeHtml(item.title).replace(/'/g, "\\'")}')">Reviews</button>
          <button class="btn btn-outline btn-sm" onclick="deleteHistoryItem('${escapeHtml(item.movie_id)}')">Remove</button>
        </div>
      </div>`;
    })
    .join("");
}

/* ---------------- TAB 4: SCENE FINDER ---------------- */

function appendChatMessage(role, html) {
  const wrap = $("#chatMessages");
  const div = document.createElement("div");
  div.className = `msg ${role === "user" ? "msg-user" : "msg-bot"}`;
  div.innerHTML = `<div class="msg-bubble">${html}</div>`;
  wrap.appendChild(div);
  wrap.scrollTop = wrap.scrollHeight;
}

async function submitSceneChat(e) {
  e.preventDefault();
  const text = $("#sceneTextInput").value.trim();
  const fileInput = $("#sceneImageInput");
  const file = fileInput.files[0];

  if (!text && !file) {
    showToast("Describe a scene or attach an image first.");
    return;
  }

  let userHtml = "";
  if (text) userHtml += `<p>${escapeHtml(text)}</p>`;
  if (file) userHtml += `<img class="chat-img-thumb" src="${$("#sceneImagePreview").src}" alt="Scene upload" />`;
  appendChatMessage("user", userHtml);

  const formData = new FormData();
  formData.append("description", text);
  if (file) formData.append("image", file);

  $("#sceneTextInput").value = "";
  clearSceneImage();
  $("#sceneSendBtn").disabled = true;

  try {
    const data = await apiJson("/api/scene-chat", { method: "POST", body: formData });
    let botHtml = `<div class="subtext" style="font-size:0.74rem">${escapeHtml(data.mode || "Scene Finder")}</div>`;
    botHtml += `<p>${escapeHtml(data.assistant_reply)}</p>`;

    if (data.visual_analysis) {
      const v = data.visual_analysis;
      botHtml += `<p class="subtext" style="font-size:0.78rem">Frame tone: ${escapeHtml(v.avg_hex)} (${escapeHtml(v.color_mood)}, ${escapeHtml(v.dimensions)})</p>`;
    }

    if (data.matches && data.matches.length) {
      botHtml += data.matches
        .map(
          (m) => `
          <div class="scene-match">
            ${m.poster_url ? `<img class="scene-match-poster" src="${escapeHtml(m.poster_url)}" referrerpolicy="no-referrer" alt="${escapeHtml(m.title)}" />` : ""}
            <div style="flex:1">
              <div style="display:flex;justify-content:space-between;gap:8px">
                <strong>${escapeHtml(m.title)} ${m.year ? `(${escapeHtml(m.year)})` : ""}</strong>
                <span class="subtext">${m.confidence}% match</span>
              </div>
              <p class="subtext" style="font-size:0.79rem;margin:4px 0 8px">${escapeHtml(m.scene_explanation || "")}</p>
              <button class="btn btn-primary btn-sm" onclick="analyzeMovie('${escapeHtml(m.title).replace(/'/g, "\\'")}')">Check Reviews</button>
            </div>
          </div>`
        )
        .join("");
    }
    appendChatMessage("bot", botHtml);
  } catch (err) {
    appendChatMessage("bot", `<p style="color:#f87171">${escapeHtml(err.message)}</p>`);
  } finally {
    $("#sceneSendBtn").disabled = false;
  }
}

function clearSceneImage() {
  $("#sceneImageInput").value = "";
  $("#sceneImagePreview").src = "";
  $("#imagePreviewWrap").classList.add("hidden");
}

/* ---------------- EVENTS ---------------- */

document.addEventListener("DOMContentLoaded", () => {
  bootstrap();

  try {
    const params = new URLSearchParams(window.location.search);
    const initialQuery = (params.get("q") || "").trim();
    const initialTab = (params.get("tab") || "").trim();
    if (initialQuery) {
      analyzeMovie(initialQuery);
    } else if (["foryou", "latest", "discover", "taste", "scene"].includes(initialTab)) {
      switchTab(initialTab);
      if (initialTab === "latest") loadLatestReleases();
    }
  } catch {}

  $$(".nav-btn").forEach((btn) => btn.addEventListener("click", () => switchTab(btn.dataset.tab)));
  $("#editTasteShortcut").addEventListener("click", () => switchTab("taste"));

  $("#movieSearchInput").addEventListener("input", (e) => {
    clearTimeout(suggestTimer);
    suggestTimer = setTimeout(() => fetchSuggestions(e.target.value), 260);
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".autocomplete-wrap")) $("#suggestBox").classList.add("hidden");
  });

  $("#movieSearchForm").addEventListener("submit", (e) => {
    e.preventDefault();
    analyzeMovie($("#movieSearchInput").value);
  });

  $$(".quick-movie").forEach((btn) => btn.addEventListener("click", () => analyzeMovie(btn.dataset.movie)));

  $$("#moodFilterBar .mood-pill").forEach((btn) =>
    btn.addEventListener("click", () => {
      $$("#moodFilterBar .mood-pill").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      state.selectedMood = btn.dataset.mood;
      refreshRecommendations(false);
    })
  );
  $("#viewAllLatestBtn").addEventListener("click", () => {
    switchTab("latest");
    if (!state.latestReleases.length) loadLatestReleases();
  });
  $$("#latestModeBar .mood-pill").forEach((btn) =>
    btn.addEventListener("click", () => {
      $$("#latestModeBar .mood-pill").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      state.latestMode = btn.dataset.mode;
      loadLatestReleases();
    })
  );
  $("#latestYearSelect").addEventListener("change", (e) => {
    state.latestYear = e.target.value;
    loadLatestReleases();
  });
  $("#refreshLatestBtn").addEventListener("click", loadLatestReleases);
  $("#langFilterSelect").addEventListener("change", (e) => {
    state.selectedLang = e.target.value;
    refreshRecommendations(false);
  });
  $("#excludeWatchedToggle").addEventListener("change", () => refreshRecommendations(false));
  $("#refreshCloudBtn").addEventListener("click", () => refreshRecommendations(true));

  $("#minRatingRange").addEventListener("input", (e) => {
    $("#minRatingVal").textContent = Number(e.target.value).toFixed(1);
  });
  $("#saveTasteBtn").addEventListener("click", saveTasteProfile);

  $("#quickLogLikedBtn").addEventListener("click", async () => {
    const title = $("#quickHistoryInput").value.trim();
    if (!title) return;
    await updateWatchHistory({ title, status: "watched", reaction: "liked" });
    $("#quickHistoryInput").value = "";
  });
  $("#quickLogDislikedBtn").addEventListener("click", async () => {
    const title = $("#quickHistoryInput").value.trim();
    if (!title) return;
    await updateWatchHistory({ title, status: "watched", reaction: "disliked" });
    $("#quickHistoryInput").value = "";
  });

  $("#sceneImageInput").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      $("#sceneImagePreview").src = ev.target.result;
      $("#imagePreviewWrap").classList.remove("hidden");
    };
    reader.readAsDataURL(file);
  });
  $("#clearSceneImageBtn").addEventListener("click", clearSceneImage);
  $("#sceneChatForm").addEventListener("submit", submitSceneChat);

  $$(".sample-btn").forEach((btn) =>
    btn.addEventListener("click", () => {
      $("#sceneTextInput").value = btn.dataset.prompt;
      $("#sceneChatForm").requestSubmit();
    })
  );

  $("#openSettingsBtn").addEventListener("click", () => $("#settingsModal").classList.remove("hidden"));
  $("#closeSettingsBtn").addEventListener("click", () => $("#settingsModal").classList.add("hidden"));
  $("#closeWatchModalBtn").addEventListener("click", () => $("#watchModal").classList.add("hidden"));
  $("#watchModal").addEventListener("click", (e) => {
    if (e.target.id === "watchModal") $("#watchModal").classList.add("hidden");
  });
  $("#saveSettingsBtn").addEventListener("click", async () => {
    await apiJson("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        gemini_api_key: $("#geminiKeyInput").value,
        omdb_api_key: $("#omdbKeyInput").value,
      }),
    });
    $("#settingsMsg").textContent = "Saved";
    showToast("API settings saved for this session.");
    setTimeout(() => $("#settingsModal").classList.add("hidden"), 500);
  });
});
