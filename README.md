# Restaurant Summarizer (ReviewFinder)

A Chrome extension and Node.js backend that aggregates and summarizes restaurant reviews from Yelp, Reddit, and web search results using **Google Gemini** and **SerpApi**.

## Project Structure

- `extension/` — Manifest V3 Chrome extension (`ReviewFinder`) with popup UI, background service worker, and content script.
- `backend/` — Express server (`server.js`) exposing `GET /summarize?restaurant=<query>&lat=<lat>&lon=<lon>`.

## Backend Setup

1. Install dependencies:

   ```bash
   cd backend
   npm install
   ```

2. Create `backend/.env` with your API keys:

   ```env
   GEMINI_API_KEY=your_gemini_api_key
   SERPAPI_API_KEY=your_serpapi_api_key
   ```

3. Start the server (runs on `http://localhost:3000`):

   ```bash
   npm start
   ```

## Extension Setup

1. Open `chrome://extensions/` in Chrome.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` directory.
4. Make sure the backend server is running locally, then open the ReviewFinder popup to search for a restaurant or food category.

## Tech Stack

- **Extension:** Chrome Extensions API (Manifest V3), HTML, CSS, JavaScript
- **Backend:** Node.js, Express, `@google/generative-ai` (`gemini-2.5-flash`), `serpapi`, `dotenv`
