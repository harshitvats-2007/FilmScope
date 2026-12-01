# FilmScope — Indian & Global Movie Review & Recommendation App

**Live Demo (Always-On Cloudflare Edge):** https://filmscope.harshitvats.workers.dev

A Python + Flask college mini-project (with an always-on Cloudflare Workers + D1 edge deployment) that dynamically pulls movie metadata, posters, and reviews from the internet (IMDb Suggest, Wikipedia, Google News India, JustWatch OTT, and optional OMDb/Gemini), ranks movies by your personal taste and watch history, and finds movies from scene descriptions or uploaded screenshots.

---

## Features

1. **Live Online Movie Search & Review Analysis**
   - Autocomplete search across all movies online via IMDb Suggest (`v3.sg.media-imdb.com`).
   - Crawls live Indian & global press reviews (Google News India RSS: *The Hindu*, *Times of India*, *Indian Express*, etc.) plus Wikipedia Critical Reception.
   - Outputs an estimated rating (`0–10`), movie type & language, sentiment breakdown bar, pros & critiques, real poster image, and clickable review links.

2. **Cloud-Backed Dynamic Recommendations (Indian & World Cinema)**
   - Continuously discovers movies from the internet tailored to your chosen Indian & global languages (**Hindi, Tamil, Telugu, Malayalam, Kannada, Marathi, Bengali, English, Korean, Japanese**), genres, moods, and liked/disliked watch history.
   - Hydrates real movie posters and plot metadata in parallel and caches them in SQLite (`cloud_movies`) so the searchable pool keeps expanding.
   - Uses **Scikit-Learn TF-IDF + Cosine Similarity** combined with user taste weights.

3. **Scene Finder Chatbot (Text + Image Upload)**
   - Describe any scene or upload a screenshot to find the movie across online film plots (or via **Gemini Multimodal Vision** when an optional API key is set).

---

## Run Locally

```powershell
.\.venv\Scripts\python.exe app.py
```

Open **http://127.0.0.1:5000** in your browser.

---

## Run Tests

```powershell
.\.venv\Scripts\python.exe -m pytest -v
```
