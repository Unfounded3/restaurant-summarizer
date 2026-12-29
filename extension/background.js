const API_BASE = 'http://localhost:3000';
const FETCH_TIMEOUT_MS = 38000;

chrome.runtime.onInstalled.addListener(() => {
  console.log('ReviewFinder v2 extension installed');
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action !== 'fetchSummary') return false;

  const { restaurantName, location } = request;
  if (!restaurantName || !restaurantName.trim()) {
    sendResponse({ error: 'Please enter a restaurant or food category.', code: 'MISSING_PARAMS' });
    return false;
  }
  if (!location || typeof location.latitude !== 'number' || typeof location.longitude !== 'number') {
    sendResponse({ error: 'Location access is required to compare nearby spots.', code: 'MISSING_LOCATION' });
    return false;
  }

  const params = new URLSearchParams({
    restaurant: restaurantName.trim(),
    lat: String(location.latitude),
    lon: String(location.longitude),
  });
  const url = `${API_BASE}/summarize?${params.toString()}`;

  (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const response = await fetch(url, { signal: controller.signal });
      const body = await response.json().catch(() => null);

      if (!response.ok) {
        sendResponse({
          error: body?.error || `Server returned an error (HTTP ${response.status}).`,
          code: body?.code || (response.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_ERROR'),
        });
        return;
      }

      if (!body || !Array.isArray(body.locations) || !body.winner) {
        sendResponse({
          error: 'Received an unexpected response format from the backend.',
          code: 'INVALID_RESPONSE',
        });
        return;
      }

      sendResponse({ data: body });
    } catch (err) {
      if (err?.name === 'AbortError') {
        sendResponse({
          error: 'The comparison timed out. Please try again.',
          code: 'UPSTREAM_TIMEOUT',
        });
        return;
      }
      console.error('Error fetching summary from backend:', err);
      sendResponse({
        error: 'Could not reach the backend server at localhost:3000. Make sure it is running.',
        code: 'NETWORK_ERROR',
      });
    } finally {
      clearTimeout(timer);
    }
  })();

  return true;
});
