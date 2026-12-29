# ReviewFinder

A Chrome extension (Manifest V3) and Node/Express backend that compares nearby restaurants side-by-side using real Google Maps reviews and structured AI summaries.

> Looking for the original hackathon submission? It is preserved under the `v1-hackathon` git tag.

## What's New in v2 (`rebuild/v2`)
- **Structured JSON outputs (`@google/genai`):** Replaced fragile raw LLM HTML with strict `responseSchema` JSON (`winner` with 0-based `index`, `comparisonSummary`, and per-location `pros`, `cons`, `verdict`).
- **Grounded factual metadata:** Names, addresses, ratings, review counts, price tiers, open/closed status, and Google Maps URLs are merged directly from SerpAPI so the model cannot fabricate them.
- **Per-location reviews:** Fetches location-specific snippets via SerpAPI `google_maps_reviews` using `data_id` (no hardcoded country filter), distinguishing same-name chain branches cleanly.
- **Faster & more resilient backend:** Parallel review fetches (`Promise.allSettled`), 30-minute in-memory TTL cache (`X-Cache: HIT | MISS`), request timeouts, `429` rate-limit handling, and retries for transient Gemini `503` spikes.
- **Redesigned rustic café UI:** Modern MV3 popup (`440px × 580px`) with a warm parchment/espresso palette, sticky frosted header, pill search bar (auto-fills from Google Search & Maps), shimmer skeleton loader, AI Verdict Banner, safe DOM rendering (zero `innerHTML`), and `?mock=true` preview modes.

## Project Structure

```text
restaurant-summarizer/
├── backend/
│   ├── server.js          # Express API (/summarize, /health)
│   ├── package.json       # @google/genai, serpapi, express, dotenv
│   └── .env.example       # Required environment variables
└── extension/
    ├── manifest.json      # Manifest V3 config
    ├── background.js      # Service worker API client with timeout
    ├── popup.html         # Extension popup shell
    ├── popup.css          # Single rustic-modern stylesheet
    ├── popup.js           # Safe DOM rendering + mock preview mode
    ├── icon.png
    └── banner.png
```

## Quick Start

### 1. Backend
```bash
cd backend
npm install
cp .env.example .env
# Add your GEMINI_API_KEY and SERPAPI_API_KEY to backend/.env
npm start
```

The server listens on `http://localhost:3000` (defaults to `gemini-3.5-flash-lite`; override with `GEMINI_MODEL` in `.env` if needed).

### 2. Chrome Extension
1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension/` directory.
4. Pin **ReviewFinder** in the toolbar.
5. Click the icon, type a dish or restaurant (or open a Google Search / Maps tab to auto-fill), allow location access, and click **Compare**.

## UI Preview Mode (No API Quota)
You can preview every popup state directly in the browser without calling SerpAPI or Gemini:

```bash
npx serve extension -l 4173
```

Then open:
- Results: `http://localhost:4173/popup.html?mock=true`
- Loading skeleton: `http://localhost:4173/popup.html?mock=true&state=loading`
- Error state: `http://localhost:4173/popup.html?mock=true&state=error`
- Empty state: `http://localhost:4173/popup.html?mock=true&state=empty`

## API Endpoints

### `GET /health`
Returns server status, active Gemini model, and cache metadata.

### `GET /summarize?restaurant=<query>&lat=<lat>&lon=<lon>[&limit=2|3]`
Returns structured comparison JSON:

```json
{
  "query": "ramen",
  "cached": false,
  "generatedAt": "2026-12-29T15:16:16.680Z",
  "winner": {
    "index": 0,
    "name": "MENSHO TOKYO",
    "reason": "Consistently praised for creative, intensely flavorful ramen bowls."
  },
  "comparisonSummary": "Concise 2-3 sentence comparison across options.",
  "locations": [
    {
      "name": "MENSHO TOKYO",
      "address": "672 Geary St, San Francisco, CA 94102",
      "rating": 4.5,
      "reviewCount": 3583,
      "price": null,
      "isOpen": false,
      "mapsUrl": "https://www.google.com/maps/search/?api=1&query=...",
      "pros": ["Creative ramen flavors", "Vegan-friendly options"],
      "cons": ["Long lines", "Limited seating"],
      "verdict": "Must-visit for bold ramen if you don't mind waiting."
    }
  ]
}
```

Error responses use `{ "error": "...", "code": "MISSING_PARAMS | RATE_LIMITED | NO_RESULTS | UPSTREAM_TIMEOUT | UPSTREAM_UNAVAILABLE | UPSTREAM_ERROR | MISCONFIGURED" }`.

## Tech Stack
- **Backend:** Node.js, Express, `@google/genai`, `serpapi`, `dotenv`
- **Extension:** Chrome Manifest V3, Vanilla JS (zero `innerHTML`), CSS custom properties
