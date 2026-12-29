const SVG_NS = 'http://www.w3.org/2000/svg';
const LOCATION_CACHE_KEY = 'rf_last_location';
const LOCATION_CACHE_MAX_AGE_MS = 15 * 60 * 1000;

const MOCK_PAYLOAD = {
  query: 'Chipotle near me',
  cached: false,
  generatedAt: new Date().toISOString(),
  winner: {
    index: 1,
    name: 'Chipotle Mexican Grill',
    reason: 'Consistent portions, faster mobile pickup, and noticeably fresher ingredients on the SoMa branch.',
  },
  comparisonSummary:
    'Both Chipotle locations serve the same menu at the same price point, so execution matters most. The 4th St branch stands out for cleaner assembly and shorter lunch delays, while the Market St spot struggles during midday rushes.',
  locations: [
    {
      name: 'Chipotle Mexican Grill',
      address: '1255 Market St, San Francisco, CA 94103',
      rating: 3.6,
      reviewCount: 418,
      price: '$$',
      isOpen: true,
      mapsUrl: 'https://www.google.com/maps/search/?api=1&query=Chipotle+1255+Market+St+San+Francisco',
      pros: ['Convenient transit access', 'Quick line turnover off-peak'],
      cons: ['Inconsistent bowl portions', 'Long waits around 12–1pm', 'Mobile orders often delayed'],
      verdict: 'Handy in a pinch, but hit-or-miss during peak lunch hours.',
    },
    {
      name: 'Chipotle Mexican Grill',
      address: '800 4th St, San Francisco, CA 94107',
      rating: 4.3,
      reviewCount: 692,
      price: '$$',
      isOpen: true,
      mapsUrl: 'https://www.google.com/maps/search/?api=1&query=Chipotle+800+4th+St+San+Francisco',
      pros: ['Generous, fresh ingredients', 'Reliable mobile pickup shelf', 'Clean dining room'],
      cons: ['Limited parking nearby', 'Guacamole sells out late'],
      verdict: 'Clearly the better branch for freshness and dependable pickup.',
    },
  ],
};

// Elements
const searchForm = document.getElementById('searchForm');
const searchInput = document.getElementById('searchInput');
const fetchBtn = document.getElementById('fetchBtn');
const content = document.getElementById('content');
const locationBadge = document.getElementById('locationBadge');
const locText = document.getElementById('locText');
const modeBadge = document.getElementById('modeBadge');

// Mode detection (?mock=true, optional &state=loading|error|empty)
const urlParams = new URLSearchParams(window.location.search);
const isMockMode = urlParams.get('mock') === 'true';
const mockState = urlParams.get('state') || 'results';

let cachedLocation = null;
let lastQuery = '';
let isLoading = false;

// --- Safe DOM & SVG Helpers (zero innerHTML) ---

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svgIcon(paths, { viewBox = '0 0 24 24', fill = 'none', stroke = 'currentColor', strokeWidth = 2 } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('fill', fill);
  if (stroke !== 'none') {
    svg.setAttribute('stroke', stroke);
    svg.setAttribute('stroke-width', String(strokeWidth));
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
  }
  svg.setAttribute('aria-hidden', 'true');
  for (const def of paths) {
    const shape = document.createElementNS(SVG_NS, def.tag || 'path');
    for (const [k, v] of Object.entries(def)) {
      if (k === 'tag') continue;
      shape.setAttribute(k, String(v));
    }
    svg.appendChild(shape);
  }
  return svg;
}

function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
  } catch {
    return null;
  }
  return null;
}

function formatNumber(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return new Intl.NumberFormat('en-US').format(n);
}

// --- Location Status & Resolution ---

function setLocationStatus(status, label) {
  locationBadge.classList.remove('is-ready', 'is-cached', 'is-error');
  if (status === 'ready') locationBadge.classList.add('is-ready');
  if (status === 'cached') locationBadge.classList.add('is-cached');
  if (status === 'error') locationBadge.classList.add('is-error');
  locText.textContent = label;
}

function readStoredLocation() {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) {
      resolve(null);
      return;
    }
    chrome.storage.local.get([LOCATION_CACHE_KEY], (result) => {
      const entry = result?.[LOCATION_CACHE_KEY];
      if (
        entry &&
        typeof entry.latitude === 'number' &&
        typeof entry.longitude === 'number' &&
        Date.now() - (entry.savedAt || 0) < LOCATION_CACHE_MAX_AGE_MS
      ) {
        resolve(entry);
      } else {
        resolve(null);
      }
    });
  });
}

function writeStoredLocation(coords) {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  chrome.storage.local.set({
    [LOCATION_CACHE_KEY]: {
      latitude: coords.latitude,
      longitude: coords.longitude,
      savedAt: Date.now(),
    },
  });
}

async function resolveLocation({ forceFresh = false } = {}) {
  if (isMockMode) {
    setLocationStatus('ready', 'San Francisco');
    return { latitude: 37.7749, longitude: -122.4194 };
  }

  if (!forceFresh && cachedLocation) return cachedLocation;

  const stored = !forceFresh ? await readStoredLocation() : null;
  if (stored) {
    cachedLocation = { latitude: stored.latitude, longitude: stored.longitude };
    setLocationStatus('cached', 'Cached GPS');
  }

  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      if (stored) {
        resolve(cachedLocation);
        return;
      }
      setLocationStatus('error', 'No GPS');
      reject(new Error('Geolocation is not available in this browser.'));
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (position) => {
        const coords = {
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        };
        cachedLocation = coords;
        writeStoredLocation(coords);
        setLocationStatus('ready', 'Live GPS');
        resolve(coords);
      },
      (err) => {
        if (stored) {
          resolve(cachedLocation);
          return;
        }
        if (err.code === 1) {
          setLocationStatus('error', 'Location blocked');
          reject(new Error('Location permission was denied. Check Chrome site/extension settings and Windows Location Services, then retry.'));
        } else if (err.code === 2) {
          setLocationStatus('error', 'Location unavailable');
          reject(new Error('Could not determine your location. Make sure Windows Location Services are turned on.'));
        } else {
          setLocationStatus('error', 'GPS timed out');
          reject(new Error('Getting your location timed out. Please retry.'));
        }
        console.warn('Geolocation error:', err.code, err.message);
      },
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 }
    );
  });
}

// --- Active Tab Auto-Fill ---

function extractQueryFromActiveTab() {
  const url = window.location.href;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    if (host.includes('google.')) {
      if (parsed.pathname.startsWith('/maps/search/')) {
        const raw = parsed.pathname.split('/maps/search/')[1]?.split('/')[0] || '';
        const decoded = decodeURIComponent(raw.replace(/\+/g, ' ')).trim();
        if (decoded) return decoded;
      }
      if (parsed.pathname.startsWith('/maps/place/')) {
        const raw = parsed.pathname.split('/maps/place/')[1]?.split('/')[0] || '';
        const decoded = decodeURIComponent(raw.replace(/\+/g, ' ')).trim();
        if (decoded) return decoded;
      }
      const qParam = parsed.searchParams.get('q');
      if (qParam) return qParam.replace(/\b(reviews?|best restaurants?)\b/gi, '').trim();
    }
  } catch {
    // ignore URL parse failures
  }

  const input = document.querySelector('textarea[name="q"], input[name="q"], input[name="query"]');
  if (input && input.value) {
    return input.value.replace(/\b(reviews?|best restaurants?)\b/gi, '').trim();
  }
  return null;
}

function autoFillFromActiveTab() {
  if (isMockMode || typeof chrome === 'undefined' || !chrome.tabs?.query || !chrome.scripting?.executeScript) {
    return;
  }
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs?.[0];
    if (!tab?.id || !tab.url || !/^https?:/i.test(tab.url)) return;

    chrome.scripting.executeScript(
      { target: { tabId: tab.id }, func: extractQueryFromActiveTab },
      (results) => {
        if (chrome.runtime.lastError) return;
        const found = results?.[0]?.result;
        if (found && !searchInput.value.trim()) {
          searchInput.value = found;
        }
      }
    );
  });
}

// --- Render States ---

function setBusy(busy) {
  isLoading = busy;
  fetchBtn.disabled = busy;
  fetchBtn.textContent = busy ? 'Finding…' : 'Compare';
}

function renderEmptyState() {
  const card = el('section', 'state-card animate-in');
  const iconWrap = el('div', 'state-icon');
  iconWrap.appendChild(
    svgIcon([
      { tag: 'path', d: 'M12 2l2.4 7.2H22l-6 4.4 2.3 7.2L12 16.4 5.7 20.8 8 13.6 2 9.2h7.6z' },
    ])
  );
  const title = el('h2', 'state-title', 'Compare nearby spots in seconds');
  const desc = el(
    'p',
    'state-desc',
    'Search a dish, cuisine, or restaurant name—or open ReviewFinder right on a Google Search or Maps tab.'
  );

  const chips = el('div', 'quick-chips');
  for (const example of ['ramen', 'tacos', 'coffee', 'Chipotle']) {
    const chip = el('button', 'quick-chip', example);
    chip.type = 'button';
    chip.addEventListener('click', () => {
      searchInput.value = example;
      runSearch(example);
    });
    chips.appendChild(chip);
  }

  card.append(iconWrap, title, desc, chips);
  content.replaceChildren(card);
}

function renderSkeleton() {
  const frag = document.createDocumentFragment();

  // Verdict Banner skeleton
  const banner = el('div', 'skeleton-banner');
  banner.append(
    el('div', 'skeleton-block skel-h-sm skel-w-35'),
    el('div', 'skeleton-block skel-h-md skel-w-65'),
    el('div', 'skeleton-block skel-h-sm skel-w-100'),
    el('div', 'skeleton-block skel-h-sm skel-w-80')
  );
  frag.appendChild(banner);

  // Two Restaurant Card skeletons
  for (let i = 0; i < 2; i += 1) {
    const card = el('div', 'skeleton-card');
    const top = el('div', 'skel-row');
    top.append(
      el('div', 'skeleton-block skel-h-md skel-w-50'),
      el('div', 'skeleton-block skel-h-lg skel-w-25')
    );
    const pills = el('div', 'skel-pills');
    pills.append(
      el('div', 'skeleton-block skel-h-lg skel-w-35'),
      el('div', 'skeleton-block skel-h-lg skel-w-35')
    );
    card.append(
      top,
      el('div', 'skeleton-block skel-h-sm skel-w-65'),
      pills,
      el('div', 'skeleton-block skel-h-sm skel-w-80')
    );
    frag.appendChild(card);
  }

  content.replaceChildren(frag);
}

function renderErrorState(message, code) {
  const card = el('section', 'state-card is-error animate-in');
  const iconWrap = el('div', 'state-icon');
  iconWrap.appendChild(
    svgIcon([
      { tag: 'circle', cx: 12, cy: 12, r: 10 },
      { tag: 'line', x1: 12, y1: 8, x2: 12, y2: 12 },
      { tag: 'line', x1: 12, y1: 16, x2: 12.01, y2: 16 },
    ])
  );

  const headings = {
    RATE_LIMITED: 'Taking a quick breather',
    UPSTREAM_UNAVAILABLE: 'AI model is busy',
    NO_RESULTS: 'Not enough nearby matches',
    UPSTREAM_TIMEOUT: 'Request timed out',
    MISSING_LOCATION: 'Location needed',
    NETWORK_ERROR: 'Backend unreachable',
  };

  const title = el('h2', 'state-title', headings[code] || 'Could not load comparison');
  const desc = el('p', 'state-desc', message || 'Something went wrong. Please try again.');

  card.append(iconWrap, title, desc);

  if (lastQuery) {
    const retry = el('button', 'retry-btn', 'Retry');
    retry.type = 'button';
    retry.addEventListener('click', () => runSearch(lastQuery, { forceFreshLocation: code === 'MISSING_LOCATION' }));
    card.appendChild(retry);
  }

  content.replaceChildren(card);
}

function renderResults(data) {
  const frag = document.createDocumentFragment();
  const winnerIndex = Number.isInteger(data.winner?.index) ? data.winner.index : 0;

  // AI Verdict Banner
  const banner = el('section', 'verdict-banner animate-in');
  banner.style.animationDelay = '0ms';

  const top = el('div', 'verdict-top');
  const kicker = el('span', 'verdict-kicker');
  kicker.appendChild(
    svgIcon([
      { tag: 'path', d: 'M12 2l2.2 6.8H21l-5.5 4 2.1 6.7L12 15.4l-5.6 4.1 2.1-6.7L3 8.8h6.8z' },
    ], { fill: 'currentColor', stroke: 'none' })
  );
  kicker.appendChild(document.createTextNode(' AI Verdict'));
  top.appendChild(kicker);

  if (data.cached) {
    top.appendChild(el('span', 'cache-tag', 'Cached'));
  }

  const winnerTitle = el('div', 'verdict-title', data.winner?.name || data.locations[winnerIndex]?.name || 'Top Pick');
  const winnerReason = el('p', 'verdict-reason', data.winner?.reason || '');
  const summary = el('p', 'verdict-summary', data.comparisonSummary || '');

  banner.append(top, winnerTitle, winnerReason, summary);
  frag.appendChild(banner);

  // Restaurant Cards
  data.locations.forEach((loc, idx) => {
    const isWinner = idx === winnerIndex;
    const card = el('article', isWinner ? 'card is-winner animate-in' : 'card animate-in');
    card.style.animationDelay = `${(idx + 1) * 75}ms`;

    // Header
    const header = el('div', 'card-header');
    const titleWrap = el('div', 'card-title-wrap');
    const nameRow = el('div', 'card-name-row');
    nameRow.appendChild(el('h3', 'card-name', loc.name || 'Restaurant'));
    if (isWinner) {
      nameRow.appendChild(el('span', 'pick-badge', '#1 Pick'));
    }
    titleWrap.appendChild(nameRow);

    if (loc.address) {
      const addr = el('div', 'card-address', loc.address);
      addr.title = loc.address;
      titleWrap.appendChild(addr);
    }

    header.appendChild(titleWrap);

    if (typeof loc.rating === 'number') {
      const pill = el('span', 'rating-pill');
      pill.appendChild(
        svgIcon([
          { tag: 'path', d: 'M12 2l2.9 6.3 6.9.8-5.1 4.7 1.4 6.8L12 17.2 5.9 20.6l1.4-6.8L2.2 9.1l6.9-.8z' },
        ], { fill: 'currentColor', stroke: 'none' })
      );
      pill.appendChild(document.createTextNode(loc.rating.toFixed(1)));
      header.appendChild(pill);
    }

    card.appendChild(header);

    // Meta row (reviewCount, price, open/closed dot)
    const meta = el('div', 'meta-row');
    const metaItems = [];

    const countStr = formatNumber(loc.reviewCount);
    if (countStr) metaItems.push(el('span', '', `${countStr} reviews`));
    if (loc.price) metaItems.push(el('span', 'price-chip', loc.price));
    if (typeof loc.isOpen === 'boolean') {
      const status = el('span', loc.isOpen ? 'status-chip is-open' : 'status-chip is-closed');
      status.appendChild(el('span', 'status-dot'));
      status.appendChild(document.createTextNode(loc.isOpen ? 'Open' : 'Closed'));
      metaItems.push(status);
    }

    metaItems.forEach((node, i) => {
      if (i > 0) meta.appendChild(el('span', 'meta-sep', '·'));
      meta.appendChild(node);
    });
    if (metaItems.length > 0) card.appendChild(meta);

    // Pros & Cons
    const pros = Array.isArray(loc.pros) ? loc.pros : [];
    const cons = Array.isArray(loc.cons) ? loc.cons : [];
    if (pros.length > 0 || cons.length > 0) {
      const signals = el('div', 'signals');

      if (pros.length > 0) {
        const proGroup = el('div', 'signal-group');
        for (const text of pros) {
          const badge = el('span', 'signal-badge is-pro');
          badge.appendChild(svgIcon([{ tag: 'polyline', points: '20 6 9 17 4 12' }], { strokeWidth: 2.5 }));
          badge.appendChild(document.createTextNode(text));
          proGroup.appendChild(badge);
        }
        signals.appendChild(proGroup);
      }

      if (cons.length > 0) {
        const conGroup = el('div', 'signal-group');
        for (const text of cons) {
          const badge = el('span', 'signal-badge is-con');
          badge.appendChild(
            svgIcon([
              { tag: 'line', x1: 18, y1: 6, x2: 6, y2: 18 },
              { tag: 'line', x1: 6, y1: 6, x2: 18, y2: 18 },
            ], { strokeWidth: 2.4 })
          );
          badge.appendChild(document.createTextNode(text));
          conGroup.appendChild(badge);
        }
        signals.appendChild(conGroup);
      }

      card.appendChild(signals);
    }

    // Footer: 1-line verdict + View on Maps link
    const footer = el('div', 'card-footer');
    footer.appendChild(el('p', 'card-verdict', loc.verdict || ''));

    const safeUrl = sanitizeHttpUrl(loc.mapsUrl);
    if (safeUrl) {
      const link = el('a', 'maps-link', 'View on Maps ');
      link.href = safeUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.appendChild(
        svgIcon([
          { tag: 'line', x1: 7, y1: 17, x2: 17, y2: 7 },
          { tag: 'polyline', points: '7 7 17 7 17 17' },
        ])
      );
      footer.appendChild(link);
    }

    card.appendChild(footer);
    frag.appendChild(card);
  });

  content.replaceChildren(frag);
}

// --- Search Action ---

async function runSearch(rawQuery, { forceFreshLocation = false } = {}) {
  const query = String(rawQuery || '').trim();
  if (!query || isLoading) {
    if (!query) renderEmptyState();
    return;
  }

  lastQuery = query;
  setBusy(true);
  renderSkeleton();

  if (isMockMode) {
    setTimeout(() => {
      setBusy(false);
      renderResults({ ...MOCK_PAYLOAD, query });
    }, 650);
    return;
  }

  let coords;
  try {
    coords = await resolveLocation({ forceFresh: forceFreshLocation });
  } catch (err) {
    setBusy(false);
    renderErrorState(err.message, 'MISSING_LOCATION');
    return;
  }

  chrome.runtime.sendMessage(
    {
      action: 'fetchSummary',
      restaurantName: query,
      location: coords,
    },
    (response) => {
      setBusy(false);
      if (chrome.runtime.lastError) {
        renderErrorState('Extension background worker did not respond. Please try again.', 'NETWORK_ERROR');
        return;
      }
      if (!response) {
        renderErrorState('No response received from the backend server.', 'NETWORK_ERROR');
        return;
      }
      if (response.error) {
        renderErrorState(response.error, response.code);
        return;
      }
      renderResults(response.data);
    }
  );
}

// --- Init ---

searchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  runSearch(searchInput.value);
});

(function init() {
  if (isMockMode) {
    document.body.classList.add('mock-page');
    modeBadge.hidden = false;
    searchInput.value = MOCK_PAYLOAD.query;
    lastQuery = MOCK_PAYLOAD.query;
    setLocationStatus('ready', 'San Francisco');

    if (mockState === 'loading') {
      setBusy(true);
      renderSkeleton();
    } else if (mockState === 'error') {
      renderErrorState('Rate limit reached with an upstream API. Please try again shortly.', 'RATE_LIMITED');
    } else if (mockState === 'empty') {
      searchInput.value = '';
      renderEmptyState();
    } else {
      renderResults(MOCK_PAYLOAD);
    }
    return;
  }

  renderEmptyState();
  autoFillFromActiveTab();
  setLocationStatus('cached', 'GPS on search');
  readStoredLocation().then((stored) => {
    if (stored) {
      cachedLocation = { latitude: stored.latitude, longitude: stored.longitude };
      setLocationStatus('cached', 'Cached GPS');
    }
  });
  if (navigator.permissions?.query) {
    navigator.permissions.query({ name: 'geolocation' }).then((status) => {
      if (status.state === 'granted') {
        resolveLocation().catch(() => {});
      } else if (status.state === 'denied') {
        setLocationStatus('error', 'Location blocked');
      }
    }).catch(() => {});
  }
})();
