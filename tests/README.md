# UNIMART End-to-End Verification Suites

This directory contains zero-dependency Node.js integration and Chrome/Edge DevTools Protocol (`tests/lib/cdp.mjs`) verification suites.

## Prerequisites

- **Node.js 20+** (built-in `fetch`, `WebSocket`, ESM).
- **JDK 21+** and **Firebase CLI** (`npx firebase emulators:exec`) for Cloud Auth + Firestore emulator suites.
- **Google Chrome** or **Microsoft Edge** installed locally (`resolveBrowserBinary`, or set `CHROME_PATH`).

---

## Cloud Mode Emulator Suites (`VITE_APP_MODE=cloud`)

Build the Cloud Emulator SPA once before running browser suites:

```powershell
$env:VITE_APP_MODE='cloud'
$env:VITE_FIREBASE_API_KEY='demo-key'
$env:VITE_FIREBASE_AUTH_DOMAIN='demo-unimart-c4.firebaseapp.com'
$env:VITE_FIREBASE_PROJECT_ID='demo-unimart-c4'
$env:VITE_FIREBASE_APP_ID='1:0:web:0'
$env:VITE_FIREBASE_AUTH_EMULATOR_HOST='http://127.0.0.1:9099'
$env:VITE_FIRESTORE_EMULATOR_HOST='127.0.0.1:8085'
npm run build
```

Run suites via Firebase Emulators:

```powershell
npx firebase emulators:exec --project demo-unimart-c4 --config firebase.json --only auth,firestore "node tests/cloud-c2-auth.mjs"
npx firebase emulators:exec --project demo-unimart-c4 --config firebase.json --only auth,firestore "node tests/cloud-c3-marketplace.mjs"
npx firebase emulators:exec --project demo-unimart-c4 --config firebase.json --only auth,firestore "node tests/cloud-c4-messaging.mjs"
npx firebase emulators:exec --project demo-unimart-c4 --config firebase.json --only auth,firestore "node tests/cloud-f1-messaging.mjs"
npx firebase emulators:exec --project demo-unimart-c4 --config firebase.json --only auth,firestore "node tests/cloud-c3-browser-journey.mjs --chrome"
npx firebase emulators:exec --project demo-unimart-c4 --config firebase.json --only auth,firestore "node tests/cloud-c4-browser-journey.mjs --chrome"
npx firebase emulators:exec --project demo-unimart-c4 --config firebase.json --only auth,firestore "node tests/cloud-f1-browser.mjs --chrome"
npx firebase emulators:exec --project demo-unimart-c4 --config firebase.json --only auth,firestore "node tests/cloud-f1-browser.mjs --edge"
```

---

## Demo Mode & Responsive Suites

```powershell
$env:VITE_DEMO_MODE='true'
npm run build

node tests/regression.mjs --preview
node tests/phase8-suite.mjs --preview --chrome
node tests/phase8-suite.mjs --preview --edge
node tests/c5-mobile-responsive-audit.mjs --chrome
```
