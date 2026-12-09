# Matchup desktop

A thin Electron window around the production web app. Nothing is duplicated:
sign-in, calls, uploads, payments and the invite sheet are the same code that
runs at https://matchup-mu.vercel.app, so every web deploy updates installed
desktop apps automatically.

## Run from source

```bash
cd desktop
npm install
npm start
```

Point it elsewhere with `MATCHUP_URL=http://localhost:5173 npm start`.

## Build installers

```bash
npm run dist:linux   # AppImage + .deb
npm run dist:win     # NSIS installer + portable .exe
```

Outputs land in `desktop/release/`. Windows builds cross-compile on Linux with
Wine; macOS builds need a Mac with an Apple developer account.

## What the shell adds

- Camera and microphone permission only for the Matchup origin.
- External links open in the default browser; only Matchup stays in the window.
- A normal desktop window, menu, reload and zoom — with no Node.js exposed to
  the page (`nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`).

The Android build in the repository root (`twa-manifest.json` lives outside the
repo, with the signing key) uses the same production URL through a Trusted Web
Activity instead.
