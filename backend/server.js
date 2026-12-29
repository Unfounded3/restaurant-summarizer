const express = require('express');
const { GoogleGenAI, Type } = require('@google/genai');
const { getJson } = require('serpapi');
require('dotenv').config();

const app = express();
const port = Number(process.env.PORT) || 3000;

const MODEL_NAME = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const CACHE_MAX_ENTRIES = 100;
const UPSTREAM_TIMEOUT_MS = 15000; // 15s per upstream API call
const ROUTE_TIMEOUT_MS = 35000; // 35s overall budget
const MAX_REVIEWS_PER_LOCATION = 8;

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// In-memory TTL cache: key -> { payload, expiresAt }
const responseCache = new Map();

// --- Structured Output Schemas (@google/genai) ---

const analysisSchema = {
  type: Type.OBJECT,
  properties: {
    type: {
      type: Type.STRING,
      enum: ['restaurant', 'category'],
      description: 'Whether the query targets a specific restaurant or a general food category.',
    },
    searchTerm: {
      type: Type.STRING,
      description: 'Normalized core search term (e.g. "Chipotle" or "ramen").',
    },
    fallbackCategory: {
      type: Type.STRING,
      description:
        'If type is "restaurant", its primary cuisine/category for finding a local competitor (e.g. "Mexican", "Bakery"). Empty string if type is "category".',
    },
  },
  required: ['type', 'searchTerm', 'fallbackCategory'],
};

const comparisonSchema = {
  type: Type.OBJECT,
  properties: {
    winner: {
      type: Type.OBJECT,
      properties: {
        index: {
          type: Type.INTEGER,
          description: '0-based index of the winning location matching one of the provided options.',
        },
        name: {
          type: Type.STRING,
          description: 'Exact name of the winning location matching one of the provided options.',
        },
        reason: {
          type: Type.STRING,
          description: 'Concise 1-sentence reason why this option wins.',
        },
      },
      required: ['index', 'name', 'reason'],
    },
    comparisonSummary: {
      type: Type.STRING,
      description: 'Concise 2-3 sentence takeaway comparing all options directly based on their reviews and ratings.',
    },
    locations: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          index: {
            type: Type.INTEGER,
            description: '0-based index corresponding to the input option.',
          },
          pros: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: '2 to 3 short bullet-length pros (3-8 words each) grounded in review snippets.',
          },
          cons: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: '1 to 3 short bullet-length cons (3-8 words each) grounded in review snippets.',
          },
          verdict: {
            type: Type.STRING,
            description: 'Crisp 1-line verdict for this specific location.',
          },
        },
        required: ['index', 'pros', 'cons', 'verdict'],
      },
    },
  },
  required: ['winner', 'comparisonSummary', 'locations'],
};

// --- Middleware ---

app.use(express.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
  res.header('Access-Control-Expose-Headers', 'X-Cache');
  next();
});

// --- Helpers ---

class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new AppError(504, 'UPSTREAM_TIMEOUT', `${label} timed out after ${Math.round(ms / 1000)}s.`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isRateLimitError(err) {
  if (!err) return false;
  const status = err.status || err.code || err.response?.status;
  if (status === 429 || status === 'RESOURCE_EXHAUSTED') return true;
  const msg = String(err.message || err).toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota')
  );
}

function isTransientError(err) {
  if (!err) return false;
  const status = err.status || err.code || err.response?.status;
  if (status === 503 || status === 502 || status === 'UNAVAILABLE') return true;
  const msg = String(err.message || err).toLowerCase();
  return msg.includes('503') || msg.includes('unavailable') || msg.includes('high demand') || msg.includes('overloaded');
}

function normalizeError(err) {
  if (err instanceof AppError) return err;
  if (isRateLimitError(err)) {
    return new AppError(429, 'RATE_LIMITED', 'Rate limit reached with an upstream API. Please try again shortly.');
  }
  if (isTransientError(err)) {
    return new AppError(503, 'UPSTREAM_UNAVAILABLE', 'The AI model is temporarily busy. Please try again in a moment.');
  }
  const msg = String(err?.message || '');
  if (msg.toLowerCase().includes('timed out') || err?.name === 'AbortError') {
    return new AppError(504, 'UPSTREAM_TIMEOUT', 'The request took too long. Please try again.');
  }
  return new AppError(500, 'UPSTREAM_ERROR', 'Failed to generate summary. Please try again.');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeCacheKey(query, lat, lon, limit) {
  const normalizedQuery = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const base = `${normalizedQuery}|${lat.toFixed(2)}|${lon.toFixed(2)}`;
  return limit === 2 ? base : `${base}|${limit}`;
}

function getCached(key) {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  // Refresh insertion order (basic LRU behavior)
  responseCache.delete(key);
  responseCache.set(key, entry);
  return entry.payload;
}

function setCached(key, payload) {
  if (responseCache.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey !== undefined) responseCache.delete(oldestKey);
  }
  responseCache.set(key, {
    payload,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

function parseIsOpen(openState) {
  if (typeof openState !== 'string' || !openState.trim()) return null;
  const text = openState.trim().toLowerCase();
  if (text.includes('temporarily closed') || text.includes('permanently closed')) return false;
  if (text.startsWith('closed') || text.includes('closed now')) return false;
  if (text.startsWith('open') || text.includes('open now') || text.includes('open 24')) return true;
  return null;
}

function buildMapsUrl(loc) {
  const title = loc.title || '';
  const address = loc.address || '';
  const query = encodeURIComponent(title || address || 'restaurant');
  if (loc.place_id) {
    return `https://www.google.com/maps/search/?api=1&query=${query}&query_place_id=${encodeURIComponent(loc.place_id)}`;
  }
  if (loc.gps_coordinates && typeof loc.gps_coordinates.latitude === 'number' && typeof loc.gps_coordinates.longitude === 'number') {
    const q = encodeURIComponent(address ? `${title} ${address}` : title || 'restaurant');
    return `https://www.google.com/maps/search/?api=1&query=${q}`;
  }
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${title} ${address}`.trim())}`;
}

function getLocationKey(loc) {
  if (loc.data_id) return `id:${loc.data_id}`;
  if (loc.place_id) return `pid:${loc.place_id}`;
  return `addr:${String(loc.title || '').toLowerCase()}|${String(loc.address || '').toLowerCase()}`;
}

function dedupeLocations(results) {
  const seen = new Set();
  const out = [];
  for (const loc of results || []) {
    if (!loc || !loc.title) continue;
    const key = getLocationKey(loc);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(loc);
  }
  return out;
}

function getPrimaryWord(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)[0] || '';
}

async function generateStructuredJson(prompt, responseSchema, label) {
  const maxAttempts = 3;
  let lastErr;
  let response;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      response = await withTimeout(
        ai.models.generateContent({
          model: MODEL_NAME,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema,
            temperature: 0.3,
          },
        }),
        UPSTREAM_TIMEOUT_MS,
        label
      );
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts && isTransientError(err)) {
        const delayMs = 700 * attempt;
        console.warn(`[v2] ${label} hit transient error (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms...`);
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }

  if (lastErr) throw lastErr;

  const text = (response.text || '').trim();
  if (!text) {
    throw new AppError(502, 'UPSTREAM_ERROR', `${label} returned an empty response.`);
  }
  try {
    return JSON.parse(text);
  } catch {
    console.error(`Failed to parse structured JSON from ${label}:`, text);
    throw new AppError(502, 'UPSTREAM_ERROR', `${label} returned invalid JSON.`);
  }
}

async function searchMaps(query, lat, lon, serpApiKey) {
  const data = await withTimeout(
    getJson({
      api_key: serpApiKey,
      engine: 'google_maps',
      q: query,
      ll: `@${lat},${lon},15z`,
      hl: 'en',
      type: 'search',
    }),
    UPSTREAM_TIMEOUT_MS,
    'Google Maps search'
  );
  if (data?.error) {
    if (isRateLimitError({ message: data.error })) {
      throw new AppError(429, 'RATE_LIMITED', 'SerpAPI rate limit reached. Please try again shortly.');
    }
    // SerpAPI returns an error string when no results exist
    if (String(data.error).toLowerCase().includes("hasn't returned any results")) {
      return [];
    }
    throw new AppError(502, 'UPSTREAM_ERROR', `Google Maps search failed: ${data.error}`);
  }
  return dedupeLocations(data.local_results || []);
}

async function fetchLocationReviews(loc, serpApiKey) {
  if (!loc.data_id) {
    return loc.description ? [`[About] ${loc.description}`] : [];
  }
  const data = await withTimeout(
    getJson({
      api_key: serpApiKey,
      engine: 'google_maps_reviews',
      data_id: loc.data_id,
      hl: 'en',
      sort_by: 'qualityScore',
    }),
    UPSTREAM_TIMEOUT_MS,
    `Reviews for ${loc.title}`
  );
  if (data?.error) {
    if (isRateLimitError({ message: data.error })) {
      throw new AppError(429, 'RATE_LIMITED', 'SerpAPI rate limit reached.');
    }
    return loc.description ? [`[About] ${loc.description}`] : [];
  }
  const reviews = (data.reviews || [])
    .filter((r) => typeof r.snippet === 'string' && r.snippet.trim().length > 0)
    .slice(0, MAX_REVIEWS_PER_LOCATION)
    .map((r) => {
      const stars = typeof r.rating === 'number' ? `${r.rating}/5` : 'unrated';
      const date = r.date ? `, ${r.date}` : '';
      const snippet = r.snippet.replace(/\s+/g, ' ').trim();
      return `[${stars}${date}] ${snippet}`;
    });

  if (reviews.length === 0 && loc.description) {
    return [`[About] ${loc.description}`];
  }
  return reviews;
}

function validateCoordinates(rawLat, rawLon) {
  if (rawLat === undefined || rawLon === undefined || rawLat === '' || rawLon === '') {
    throw new AppError(400, 'MISSING_PARAMS', 'Latitude and longitude are required.');
  }
  const lat = Number(rawLat);
  const lon = Number(rawLon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    throw new AppError(400, 'MISSING_PARAMS', 'Latitude and longitude must be valid coordinates.');
  }
  return { lat, lon };
}

// --- Routes ---

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    model: MODEL_NAME,
    cacheSize: responseCache.size,
    ttlMinutes: CACHE_TTL_MS / 60000,
  });
});

app.get('/summarize', async (req, res) => {
  const startedAt = Date.now();
  const restaurantQuery = String(req.query.restaurant || '').trim();
  const serpApiKey = process.env.SERPAPI_API_KEY;
  const geminiApiKey = process.env.GEMINI_API_KEY;

  try {
    if (!restaurantQuery) {
      throw new AppError(400, 'MISSING_PARAMS', 'Restaurant name or food category is required.');
    }
    const { lat, lon } = validateCoordinates(req.query.lat, req.query.lon);

    const parsedLimit = Number.parseInt(String(req.query.limit || '2'), 10);
    const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 2), 3) : 2;

    if (!geminiApiKey || geminiApiKey === 'YOUR_GEMINI_API_KEY_HERE') {
      throw new AppError(500, 'MISCONFIGURED', 'Gemini API key is not configured on the server.');
    }
    if (!serpApiKey || serpApiKey === 'YOUR_SERPAPI_API_KEY_HERE') {
      throw new AppError(500, 'MISCONFIGURED', 'SerpAPI key is not configured on the server.');
    }

    const cacheKey = makeCacheKey(restaurantQuery, lat, lon, limit);
    const cachedPayload = getCached(cacheKey);
    if (cachedPayload) {
      res.set('X-Cache', 'HIT');
      return res.json({
        ...cachedPayload,
        cached: true,
      });
    }

    res.set('X-Cache', 'MISS');

    const runPipeline = async () => {
      // Step 1: Analyze query + determine fallback category in a single structured call
      console.log(`[v2] Step 1: Analyzing "${restaurantQuery}"`);
      const analysisPrompt = `
Analyze this restaurant search query: "${restaurantQuery}".
- If the user is searching for a specific restaurant or chain (e.g. "Chipotle", "Tartine Bakery", "Starbucks near me"), set type to "restaurant", searchTerm to the core restaurant name, and fallbackCategory to its primary cuisine/category (e.g. "Mexican", "Bakery", "Coffee").
- If the user is searching for a food category or dish (e.g. "ramen", "best pizza near me"), set type to "category", searchTerm to the clean query term, and fallbackCategory to "".
`.trim();

      const analysis = await generateStructuredJson(analysisPrompt, analysisSchema, 'Query analysis');
      const queryType = analysis.type === 'restaurant' ? 'restaurant' : 'category';
      const searchTerm = (analysis.searchTerm || restaurantQuery).trim();
      const fallbackCategory = (analysis.fallbackCategory || '').trim();

      // Step 2: Search Google Maps near the user's coordinates
      console.log(`[v2] Step 2: Maps search for "${searchTerm}" near ${lat},${lon}`);
      let locations = await searchMaps(searchTerm, lat, lon, serpApiKey);

      // If only 1 result for a specific restaurant, find a distinct local competitor
      if (locations.length === 1 && queryType === 'restaurant') {
        const primary = locations[0];
        const primaryKey = getLocationKey(primary);
        const primaryWord = getPrimaryWord(primary.title);
        const rivalQuery = fallbackCategory || primary.type || 'restaurants';

        console.log(`[v2] Step 2b: Finding competitor using category "${rivalQuery}"`);
        const competitors = await searchMaps(rivalQuery, lat, lon, serpApiKey);
        const nonSameBrand = competitors.filter((loc) => {
          if (getLocationKey(loc) === primaryKey) return false;
          const word = getPrimaryWord(loc.title);
          return !primaryWord || word !== primaryWord;
        });
        const anyDistinct = competitors.filter((loc) => getLocationKey(loc) !== primaryKey);
        const candidates = nonSameBrand.length > 0 ? nonSameBrand : anyDistinct;
        locations.push(...candidates.slice(0, limit - locations.length));
      }

      locations = locations.slice(0, limit);

      if (locations.length === 0) {
        throw new AppError(404, 'NO_RESULTS', `No restaurants found for "${searchTerm}" near your location.`);
      }
      if (locations.length < 2) {
        throw new AppError(
          404,
          'NO_RESULTS',
          `Found only one option for "${searchTerm}" near you and no nearby rival to compare.`
        );
      }

      // Step 3: Fetch location-specific reviews in parallel via data_id
      console.log(
        `[v2] Step 3: Fetching reviews in parallel for ${locations.map((l) => `"${l.title}"`).join(', ')}`
      );
      const reviewSettled = await Promise.allSettled(
        locations.map((loc) => fetchLocationReviews(loc, serpApiKey))
      );

      // If every single fetch failed due to rate limit, surface 429 cleanly
      const allRateLimited =
        reviewSettled.every((r) => r.status === 'rejected' && isRateLimitError(r.reason));
      if (allRateLimited) {
        throw new AppError(429, 'RATE_LIMITED', 'SerpAPI rate limit reached while loading reviews.');
      }

      const reviewsByIndex = reviewSettled.map((result, idx) => {
        if (result.status === 'fulfilled') return result.value;
        console.warn(`[v2] Review fetch failed for "${locations[idx].title}":`, result.reason?.message);
        return locations[idx].description ? [`[About] ${locations[idx].description}`] : [];
      });

      // Step 4: Generate strict structured JSON comparison
      const optionsText = locations
        .map((loc, idx) => {
          const snippets =
            reviewsByIndex[idx].length > 0
              ? reviewsByIndex[idx].map((s) => `  - ${s}`).join('\n')
              : '  - No detailed review snippets available; rely carefully on rating and metadata.';
          return [
            `Option ${idx}:`,
            `  Name: ${loc.title}`,
            `  Address: ${loc.address || 'Unknown'}`,
            `  Rating: ${loc.rating ?? 'N/A'} (${loc.reviews ?? 0} reviews)`,
            `  Price: ${loc.price || 'N/A'}`,
            `  Hours/State: ${loc.open_state || 'Unknown'}`,
            `  Reviews:`,
            snippets,
          ].join('\n');
        })
        .join('\n\n');

      console.log('[v2] Step 4: Generating structured comparison JSON');
      const comparisonPrompt = `
You are a concise, honest local dining guide comparing ${locations.length} options for the user's query: "${restaurantQuery}".

Use ONLY the data below. When two locations share the same chain name, distinguish them carefully using their specific addresses and review snippets.

${optionsText}

Requirements:
- Pick the single best overall option in "winner" using its exact 0-based "index", exact "name", and a concise 1-sentence "reason".
- Write a crisp 2-3 sentence "comparisonSummary" highlighting meaningful differences (food quality, waits, consistency, value, vibe).
- For every option (index 0 through ${locations.length - 1}), provide:
  - "pros": 2 to 3 short phrases (3-8 words each)
  - "cons": 1 to 3 short phrases (3-8 words each)
  - "verdict": 1 concise sentence tailored to that exact location
- Do not fabricate facts not supported by the provided ratings or snippets.
`.trim();

      const comparison = await generateStructuredJson(comparisonPrompt, comparisonSchema, 'Comparison generation');

      // Step 5: Merge factual Maps fields with LLM insights
      const insightsByIndex = new Map();
      for (const item of comparison.locations || []) {
        if (typeof item.index === 'number') {
          insightsByIndex.set(item.index, item);
        }
      }

      const mergedLocations = locations.map((loc, idx) => {
        const insight = insightsByIndex.get(idx) || {};
        return {
          name: loc.title,
          address: loc.address || null,
          rating: typeof loc.rating === 'number' ? loc.rating : null,
          reviewCount: typeof loc.reviews === 'number' ? loc.reviews : null,
          price: loc.price || null,
          isOpen: parseIsOpen(loc.open_state),
          mapsUrl: buildMapsUrl(loc),
          pros: Array.isArray(insight.pros) ? insight.pros.filter(Boolean).slice(0, 4) : [],
          cons: Array.isArray(insight.cons) ? insight.cons.filter(Boolean).slice(0, 4) : [],
          verdict: typeof insight.verdict === 'string' && insight.verdict.trim()
            ? insight.verdict.trim()
            : 'Solid local option worth considering.',
        };
      });

      const rawWinnerIdx = Number.isInteger(comparison.winner?.index) ? comparison.winner.index : 0;
      const winnerIdx = rawWinnerIdx >= 0 && rawWinnerIdx < mergedLocations.length ? rawWinnerIdx : 0;

      const payload = {
        query: restaurantQuery,
        cached: false,
        generatedAt: new Date().toISOString(),
        winner: {
          index: winnerIdx,
          name: mergedLocations[winnerIdx].name,
          reason: typeof comparison.winner?.reason === 'string' && comparison.winner.reason.trim()
            ? comparison.winner.reason.trim()
            : 'Strongest overall mix of ratings and review feedback.',
        },
        comparisonSummary: typeof comparison.comparisonSummary === 'string' && comparison.comparisonSummary.trim()
          ? comparison.comparisonSummary.trim()
          : 'Compare the pros, cons, and ratings below to pick the best fit.',
        locations: mergedLocations,
      };

      setCached(cacheKey, payload);
      console.log(
        `[v2] Done in ${Date.now() - startedAt}ms — winner: #${winnerIdx} ${payload.winner.name}`
      );
      return payload;
    };

    const result = await withTimeout(runPipeline(), ROUTE_TIMEOUT_MS, 'Summary request');
    return res.json(result);
  } catch (err) {
    const normalized = normalizeError(err);
    console.error(`[v2] Error (${normalized.status} ${normalized.code}):`, err.message || err);
    return res.status(normalized.status).json({
      error: normalized.message,
      code: normalized.code,
    });
  }
});

app.listen(port, () => {
  console.log(`ReviewFinder v2 backend listening at http://localhost:${port} (model: ${MODEL_NAME})`);
});
