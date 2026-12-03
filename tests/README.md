# UNIMART Portable Regression Suite

This directory contains zero-dependency Node.js end-to-end verification scripts driven over Chrome DevTools Protocol (CDP).

## Prerequisites

- Node.js 20+ (built-in `fetch` and `WebSocket`)
- Google Chrome or Microsoft Edge installed locally (auto-detected, or set `CHROME_PATH`)
- Running UNIMART frontend server (`npm run dev` on port `5173` or `npm run preview`)

## Usage

Run against an active local server (`UNIMART_URL` defaults to `http://127.0.0.1:5173`):

```bash
node tests/regression.mjs
```

Run automatically against a built `vite preview` server (`http://127.0.0.1:4173`):

```bash
npm run build
node tests/regression.mjs --preview
```

Optional environment variables:

- `UNIMART_URL`: Override target URL (e.g. `http://localhost:5173`)
- `CHROME_PATH`: Explicit browser executable path if installed in a non-standard location
- `CDP_PORT`: Override local Chrome debugging port (default `9245`)
