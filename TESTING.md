# Testing

## Static Checks

```powershell
npm run test:static
```

This syntax-checks the service worker, popup script, and Reddit content script.

## Full Test Pass

```powershell
npm run test:all
```

Run extension tests sequentially, including release-readiness validation. Do not run storage-backed browser tests in parallel because they use the same unpacked extension ID and `chrome.storage.sync`, so concurrent runs can overwrite each other's configured post limits.

## Release Package

```powershell
npm run build:dist
```

This creates a clean `dist/` folder with only store-loadable extension assets:

- `manifest.json`
- `background.js`
- `content-scripts/`
- `popup/`
- `images/`

Do not upload the project root to the Chrome Web Store. The project root includes tests, artifacts, docs, and research notes.

## Chrome Web Store

`scripts/webstore.js` reads the store numbers and publishes new packages through the Chrome Web Store API. It needs the service account key in `CHROME_WEBSTORE_KEY`.

```powershell
node scripts/webstore.js stats 28
node scripts/webstore.js status
node scripts/webstore.js upload release/reddit-scroll-limiter-1.0.3.zip
node scripts/webstore.js submit
```

`upload` only saves a draft. `submit` sends it to review, and Google publishes it once it is approved. The API can't change the store description or the screenshots, so edit those in the developer dashboard before you submit.

In `stats`, `installs` is close to the number of active users every day, so don't read it as new installs per day.

## Release-Readiness Test

```powershell
npm run test:release
```

This rebuilds `dist/`, validates the packaged extension, then runs the UI smoke test against the packaged `dist/` extension. Set `RSL_RELEASE_LIVE=1` to also run live Reddit validation against `dist/`. It checks:

- `dist/` excludes tests, artifacts, docs, and package metadata
- packaged JS has no debug/test residue such as `__redditScrollLimiter`
- manifest permissions are limited to `storage`
- no remote scripts, styles, analytics endpoints, or broad host permissions are present
- icon files match the manifest dimensions
- `PRIVACY.md` documents local-only `chrome.storage.sync` settings
- fresh install defaults restore `postLimit = 100`, `enabled = true`, post-based mode, warning defaults, and time/subreddit/snooze settings
- packaged `dist/` passes the UI smoke test below

The release test notes that the current icons are development placeholders. Replace them with polished icons before store submission unless you explicitly approve shipping the placeholders.

## Automated Chromium Smoke Test

```powershell
npm run test:runtime
```

The runtime smoke test launches an automation-friendly Chromium browser with this folder loaded as an unpacked extension. It verifies that the service worker loads, the content script initializes on `www.reddit.com`, route state is persisted through `chrome.storage.local`, configured settings round-trip through extension storage, and the popup page renders without inline-script CSP issues. It does not inject fake Reddit posts or validate post-count blocker behavior; live Reddit tests cover that behavior against real rendered posts.

By default, the test prefers Chrome for Testing or Chromium, then falls back to Microsoft Edge. Normal branded Google Chrome is not used by default because recent Chrome builds ignore `--load-extension` in command-line automation.

To force a specific browser:

```powershell
$env:RSL_BROWSER_PATH = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
npm run test:runtime
```

For exact consumer Chrome validation, load the extension manually:

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Choose Load unpacked.
4. Select `C:\Users\Home\redditFiniteScroll`.
5. Refresh any open Reddit tabs.

## Automated UI Smoke Test

```powershell
npm run test:ui
```

This launches the same automation-friendly Chromium browser. The blocker checks run on a synthetic feed that the test serves at `https://www.reddit.com/` through DevTools request interception, so the content script injects as it does on Reddit and the test does not depend on the live site. It checks:

- the default popup fits Chrome's 320x600 popup with no scroll, with the on/off switch in the header
- a saved change shows "Saved" in the heading of the section that changed
- feed rules keep the listed feeds visible, with their value, in every mode
- reset session needs a second click
- the break link rejects anything but an http(s) URL with an inline error
- limit mode, time limit, pause-when-hidden, feed rules, warning and snooze controls persist to extension storage
- the break dialog renders in a shadow root that page CSS cannot restyle, follows a light or dark page, and states the end time once as a live countdown
- dialog buttons answer hover, and Escape and the wheel cannot hide the dialog
- Return to viewed posts clears the block, and Space typed in a page input does not bring it back
- with a break link set, its button is the primary action and navigates the tab

The test writes screenshots of the popup (default, after a save, each disclosure open, and the break link error) and the dialog (`artifacts/dialog-light.png`, `artifacts/dialog-dark.png`) to `artifacts/`.

## Live Reddit UI and Functionality Test

```powershell
npm run test:live
```

This is an on-demand live-site test. It uses public Reddit pages anonymously and does not inject fake posts, replace Reddit's DOM, use credentials, or rely on saved cookies. It configures the extension with a low post limit through the real popup/extension storage, then validates the limiter against actual rendered Reddit posts.

Because this hits the live Reddit website, failures can come from network issues, Reddit outages, anti-bot pages, consent/interstitial pages, or markup changes. For that reason, this test is intended for local validation rather than a hard CI gate.

A Reddit page that shows no posts, such as a bot check, is a skip and not a failure. The run still prints `"ok": true` and exits with code 0. Read `skips` in the output before you count the run as a pass. If `livePosts.modern` is empty, the break dialog was not checked on modern Reddit.

The test checks:

- popup reflects live configured storage (`postLimit = 5`) plus post-based mode, warning defaults, feed-rule defaults, and timer defaults
- `https://www.reddit.com/r/popular/` renders real post candidates
- real post IDs/permalinks are collected from Reddit DOM
- at least five distinct real posts cross the viewport while scrolling
- the break dialog in the shadow root of `#reddit-scroll-limiter-overlay` says `You've scrolled through 5 posts` and has a **Return to viewed posts** button
- scrolling down stays locked while the dialog is open
- **Return to viewed posts** closes the dialog and moves back up to the viewed posts
- the dialog comes back when you scroll down to the limit again
- optional `https://old.reddit.com/r/popular/` coverage activates at three real posts or soft-skips with a reason

The test writes screenshots to:

- `artifacts/live-popup-ui.png`
- `artifacts/live-reddit-blocker-ui.png`
- `artifacts/live-old-reddit-blocker-ui.png` when old Reddit coverage activates

Useful overrides:

```powershell
$env:RSL_BROWSER_PATH = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
$env:RSL_LIVE_REDDIT_URL = "https://www.reddit.com/r/popular/"
$env:RSL_LIVE_POST_LIMIT = "5"
npm run test:live
```
