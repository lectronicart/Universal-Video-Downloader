# Universal Video Downloader

Desktop app to inspect a video webpage URL, choose a format, and download video with audio merged when needed.

## Git Help
- Project-specific Git notes: `docs/PROJECT_GIT_CHEATSHEET.md`
- Reusable Git/GitHub reference: `docs/GITHUB_CHEATSHEET.md`

## Run in browser
```bash
cd "/Volumes/The Black Box/ChatGPT Codex/universal-video-downloader"
npm install
npm start
```
Open: `http://127.0.0.1:3000`

## Run desktop app
```bash
npm run electron
```

## Build macOS DMG
Unsigned local build:
```bash
npm run dist:mac:unsigned
```

Signed/notarized build:
```bash
export APPLE_ID="you@example.com"
export APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"
export APPLE_TEAM_ID="YOURTEAMID"
# optional
export CSC_NAME="Developer ID Application: Your Name (TEAMID)"
npm run dist:mac
```

Output:
- `dist/Universal Video Downloader-<version>-arm64.dmg`

## Requirements
- `yt-dlp` installed
- `ffmpeg` installed (for merge and best compatibility)

## Skool / Private Pages
For private videos (for example `skool.com` classroom pages), enable login cookies in the app:
- Check `Use logged-in browser cookies`
- Pick the browser where you are already signed in
- For Chrome on this machine, leave profile blank or use `Default` (there is no `Profile 1`)
- Analyze URL again, then queue download

## SQLite Native Rebuild
If Electron shows a `better-sqlite3` / `NODE_MODULE_VERSION` mismatch:

```bash
cd "/Volumes/The Black Box/ChatGPT Codex/universal-video-downloader"
npm install
npm run rebuild:native:electron
npm run electron
```

One-command variant:
```bash
npm run electron:sqlite
```

## Notes
- Queue/history/logs persist in local SQLite DB under user app data.
- Downloads are saved to `~/Downloads/Universal Video Downloader` when packaged.
- `rebuild:native:electron` compiles `better-sqlite3` for Electron from a no-space temp path to avoid build failures from the current folder name.
- If you rebuild for Electron, browser mode (`npm start`) may use JSON fallback unless you run `npm run rebuild:native:node` first.
