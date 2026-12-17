const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const EXTENSION_ROOT = process.env.RSL_EXTENSION_ROOT
  ? path.resolve(process.env.RSL_EXTENSION_ROOT)
  : PROJECT_ROOT;
const ARTIFACTS_DIR = process.env.RSL_ARTIFACTS_DIR
  ? path.resolve(process.env.RSL_ARTIFACTS_DIR)
  : path.join(PROJECT_ROOT, "artifacts");
const REMOTE_DEBUGGING_PORT = Number(process.env.RSL_DEBUG_PORT || randomPort());
const START_TIMEOUT_MS = 15000;
const LIVE_TIMEOUT_MS = 60000;
const POST_LIMIT = Number(process.env.RSL_FEED_RULE_POST_LIMIT || 20);
const LIMITED_URL = process.env.RSL_FEED_RULE_LIMITED_URL || "https://www.reddit.com/r/popular/";
const EXCLUDED_URL = process.env.RSL_FEED_RULE_EXCLUDED_URL || "https://www.reddit.com/r/cybersecurity/";
const EXCLUDED_FEED = process.env.RSL_FEED_RULE_EXCLUDED_FEED || "cybersecurity";
const MIN_VISIBILITY_RATIO = 0.5;

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
});

async function main() {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

  const browserPath = resolveBrowserPath();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-feed-rule-live-"));
  const browser = launchBrowser(browserPath, profileDir);

  try {
    await waitForJson(`http://127.0.0.1:${REMOTE_DEBUGGING_PORT}/json/version`, START_TIMEOUT_MS);
    const worker = await waitForExtensionWorker();
    const extensionId = extractExtensionId(worker.url);

    await configureFeedRuleStorage(extensionId);

    const page = await connectToFirstPage();
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1200,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    });

    const runtimeErrors = [];
    page.on("Runtime.exceptionThrown", (params) => {
      runtimeErrors.push(params.exceptionDetails?.text || "Runtime exception");
    });

    await navigateAndWait(page, LIMITED_URL);
    const readiness = await waitForLivePosts(page, POST_LIMIT);
    assert(readiness.ok, `Timed out waiting for ${POST_LIMIT} live posts on limited feed; found ${readiness.posts.length}.`);

    const activation = await scrollLiveFeedUntilBlocked(page, POST_LIMIT);
    if (!activation.ok) {
      const failedScreenshot = path.join(ARTIFACTS_DIR, "live-feed-rule-popular-no-blocker.png");
      await captureScreenshot(page, failedScreenshot);
      const storageDump = await getExtensionStorageDump(extensionId);
      const domSummary = await getDomSummary(page);
      throw new Error(JSON.stringify({
        reason: activation.reason,
        screenshot: failedScreenshot,
        blocker: activation.blocker,
        automationViewedPosts: activation.posts.length,
        storage: storageDump,
        domSummary
      }, null, 2));
    }
    const limitedScreenshot = path.join(ARTIFACTS_DIR, "live-feed-rule-popular-blocked.png");
    await captureScreenshot(page, limitedScreenshot);

    await navigateAndWait(page, EXCLUDED_URL);
    const excludedReadiness = await waitForLivePosts(page, 1);
    assert(excludedReadiness.ok, `Timed out waiting for a live post on excluded feed ${EXCLUDED_URL}.`);
    const excludedState = await waitForUnblocked(page, 10000);
    assert(!excludedState.present, `Excluded feed still showed blocker UI: ${excludedState.text}`);
    assert(!excludedState.blocked, "Excluded feed still had the blocked body class.");
    assert(excludedState.href.includes("/r/cybersecurity"), `Expected to be on r/cybersecurity, got ${excludedState.href}.`);
    const excludedScreenshot = path.join(ARTIFACTS_DIR, "live-feed-rule-cybersecurity-unblocked.png");
    await captureScreenshot(page, excludedScreenshot);

    assert(runtimeErrors.length === 0, `Runtime errors during feed-rule live test: ${runtimeErrors.join("; ")}`);

    page.close();
    console.log(JSON.stringify({
      ok: true,
      browserPath,
      extensionId,
      settings: {
        postLimit: POST_LIMIT,
        subredditMode: "exclude_listed",
        subredditBlocklist: [EXCLUDED_FEED]
      },
      limited: {
        url: LIMITED_URL,
        blockerText: activation.blocker.text,
        viewedPosts: activation.posts.length,
        screenshot: limitedScreenshot
      },
      excluded: {
        url: EXCLUDED_URL,
        blockerPresent: excludedState.present,
        blockedClass: excludedState.blocked,
        observedPosts: excludedReadiness.posts.length,
        screenshot: excludedScreenshot
      }
    }, null, 2));
  } finally {
    browser.kill();
    await sleep(1000);
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {}
  }
}

async function configureFeedRuleStorage(extensionId) {
  const page = await newPage(`chrome-extension://${extensionId}/popup/popup.html`);
  await page.send("Page.enable");
  await page.send("Runtime.enable");

  try {
    await page.waitFor("Page.loadEventFired", 10000);
  } catch {
    await sleep(1000);
  }

  await page.evaluate(`new Promise((resolve) => chrome.storage.local.clear(resolve))`);
  await page.evaluate(`new Promise((resolve) => {
    chrome.storage.sync.set({
      postLimit: ${POST_LIMIT},
      enabled: true,
      resetAfterMinutes: 30,
      lockoutMinutes: 30,
      snoozeEnabled: true,
      snoozeMinutes: 5,
      snoozePostCount: 5,
      snoozeLimitPerSession: 1,
      showCountdown: true,
      limitMode: "posts",
      timeLimitMinutes: 30,
      pauseTimerWhenTabHidden: true,
      subredditMode: "exclude_listed",
      subredditAllowlist: [],
      subredditBlocklist: [${JSON.stringify(EXCLUDED_FEED)}],
      warningEnabled: true,
      warningThresholdPercent: 80
    }, resolve);
  })`);
  await sleep(1000);

  const stored = await page.evaluate(`new Promise((resolve) => {
    chrome.storage.sync.get(["postLimit", "subredditMode", "subredditBlocklist"], resolve);
  })`);
  page.close();

  assert(stored.postLimit === POST_LIMIT, `Expected postLimit ${POST_LIMIT}, got ${stored.postLimit}.`);
  assert(stored.subredditMode === "exclude_listed", `Expected exclude_listed mode, got ${stored.subredditMode}.`);
  assert(
    JSON.stringify(stored.subredditBlocklist) === JSON.stringify([EXCLUDED_FEED]),
    `Expected blocklist [${EXCLUDED_FEED}], got ${JSON.stringify(stored.subredditBlocklist)}.`
  );
}

async function getExtensionStorageDump(extensionId) {
  const page = await newPage(`chrome-extension://${extensionId}/popup/popup.html`);
  await page.send("Runtime.enable");

  try {
    await page.waitFor("Page.loadEventFired", 10000);
  } catch {
    await sleep(1000);
  }

  const dump = await page.evaluate(`new Promise((resolve) => {
    chrome.storage.sync.get(null, (sync) => {
      chrome.storage.local.get(null, (local) => resolve({ sync, local }));
    });
  })`);
  page.close();
  return dump;
}

async function getDomSummary(page) {
  return page.evaluate(`(() => {
    const selectors = {
      shredPosts: document.querySelectorAll("shreddit-post").length,
      postContainers: document.querySelectorAll("[data-testid='post-container']").length,
      articles: document.querySelectorAll("article[aria-label]").length,
      commentLinks: Array.from(document.querySelectorAll("a[href*='/comments/']")).length
    };
    return {
      href: location.href,
      scrollY: window.scrollY,
      height: document.documentElement.scrollHeight,
      selectors,
      bodyBlocked: document.body.classList.contains("reddit-scroll-limiter-blocked"),
      htmlBlocked: document.documentElement.classList.contains("reddit-scroll-limiter-blocked")
    };
  })()`);
}

async function navigateAndWait(page, url) {
  await page.send("Page.navigate", { url });

  try {
    await page.waitFor("Page.loadEventFired", 25000);
  } catch {
    await sleep(5000);
  }

  await sleep(3500);

  const state = await page.evaluate(`(() => ({
    href: location.href,
    title: document.title,
    bodyText: document.body?.innerText?.slice(0, 600) || "",
    statusLikeNetworkError: document.body?.innerText?.includes("This site can't be reached") || false
  }))()`);

  assert(state.href.includes(new URL(url).hostname), `Navigated away to ${state.href}.`);
  assert(!state.statusLikeNetworkError, "Browser showed a network error page.");
}

async function waitForLivePosts(page, minimumPosts) {
  const started = Date.now();
  let posts = [];

  while (Date.now() - started < LIVE_TIMEOUT_MS) {
    posts = await collectLivePostEvidence(page, false);
    if (posts.length >= minimumPosts) {
      return { ok: true, posts };
    }

    await page.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: 600,
      y: 700,
      deltaY: 650,
      deltaX: 0
    });
    await sleep(1200);
  }

  return { ok: false, posts };
}

async function scrollLiveFeedUntilBlocked(page, postLimit) {
  const viewed = new Map();
  const started = Date.now();

  while (Date.now() - started < LIVE_TIMEOUT_MS) {
    const visiblePosts = await collectLivePostEvidence(page, true);
    for (const post of visiblePosts) {
      viewed.set(post.id, post);
    }

    const blocker = await getBlockerState(page);
    if (blocker.present) {
      if (!blocker.text.includes(`You have scrolled through ${postLimit} posts`)) {
        return {
          ok: false,
          reason: `Blocker text did not include expected count ${postLimit}: ${blocker.text}`,
          blocker,
          posts: Array.from(viewed.values())
        };
      }

      if (!blocker.blocked) {
        return {
          ok: false,
          reason: "Blocker appeared but blocked body class was not applied.",
          blocker,
          posts: Array.from(viewed.values())
        };
      }

      return {
        ok: true,
        blocker,
        posts: Array.from(viewed.values()).slice(0, postLimit)
      };
    }

    await page.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: 600,
      y: 710,
      deltaY: 520,
      deltaX: 0
    });
    await sleep(700);
  }

  return {
    ok: false,
    reason: `Timed out before blocker activated; viewed ${viewed.size} real posts.`,
    blocker: await getBlockerState(page),
    posts: Array.from(viewed.values())
  };
}

async function waitForUnblocked(page, timeoutMs) {
  const started = Date.now();
  let state = await getBlockerState(page);

  while (Date.now() - started < timeoutMs) {
    state = await getBlockerState(page);
    if (!state.present && !state.blocked) {
      return state;
    }
    await sleep(250);
  }

  return state;
}

async function collectLivePostEvidence(page, visibleOnly) {
  return page.evaluate(`(() => {
    const visibleOnly = ${JSON.stringify(visibleOnly)};
    const candidates = Array.from(document.querySelectorAll("shreddit-post, [data-testid='post-container'], article[aria-label]"));
    const seen = new Set();
    const posts = [];

    for (const element of candidates) {
      const evidence = getEvidence(element);
      if (!evidence || seen.has(evidence.id)) continue;
      if (visibleOnly && getVisibleRatio(element) < ${MIN_VISIBILITY_RATIO}) continue;
      seen.add(evidence.id);
      posts.push(evidence);
    }

    return posts.slice(0, 30);

    function getEvidence(element) {
      const href = findCommentsHref(element);
      const idMatch = href && href.match(/\\/comments\\/([a-z0-9]+)/i);
      const id = idMatch ? idMatch[1].toLowerCase() : "";
      if (!id) return null;

      if (element.matches("article[aria-label]") && !idMatch) {
        return null;
      }

      const title =
        element.querySelector("h1, h2, h3, [slot='title']")?.textContent ||
        element.getAttribute("aria-label") ||
        "";

      return {
        id,
        permalink: href || "",
        title: title.trim().replace(/\\s+/g, " ").slice(0, 140)
      };
    }

    function findCommentsHref(element) {
      const hrefs = [];
      if (element.href) hrefs.push(element.href);
      for (const link of element.querySelectorAll("a[href]")) {
        hrefs.push(link.href);
      }
      return hrefs.find((href) => /\\/comments\\/[a-z0-9]+/i.test(href)) || "";
    }

    function getVisibleRatio(element) {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return 0;
      const visibleTop = Math.max(rect.top, 0);
      const visibleBottom = Math.min(rect.bottom, window.innerHeight);
      const visibleHeight = Math.max(0, visibleBottom - visibleTop);
      return visibleHeight / rect.height;
    }
  })()`);
}

async function getBlockerState(page) {
  return page.evaluate(`(() => {
    const overlay = document.getElementById("reddit-scroll-limiter-overlay");
    const card = document.getElementById("reddit-scroll-limiter-feed-card");
    const warning = document.getElementById("reddit-scroll-limiter-warning");
    return {
      href: location.href,
      present: Boolean(overlay) || Boolean(card),
      overlayPresent: Boolean(overlay),
      cardPresent: Boolean(card),
      warningPresent: Boolean(warning),
      text: card ? card.innerText : (overlay ? overlay.innerText : ""),
      blocked: document.body.classList.contains("reddit-scroll-limiter-blocked")
    };
  })()`);
}

async function captureScreenshot(page, filePath) {
  const result = await page.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false
  });

  fs.writeFileSync(filePath, Buffer.from(result.data, "base64"));
}

function resolveBrowserPath() {
  if (process.env.RSL_BROWSER_PATH) {
    if (!fs.existsSync(process.env.RSL_BROWSER_PATH)) {
      throw new Error(`RSL_BROWSER_PATH does not exist: ${process.env.RSL_BROWSER_PATH}`);
    }

    return process.env.RSL_BROWSER_PATH;
  }

  const candidates = [
    "C:\\Program Files\\Google\\Chrome for Testing\\Application\\chrome.exe",
    path.join(os.homedir(), ".cache", "chrome-for-testing", "chrome-win64", "chrome.exe"),
    "C:\\Program Files\\Chromium\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
  ];

  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (found) {
    return found;
  }

  throw new Error("No automation-friendly Chromium browser found. Set RSL_BROWSER_PATH.");
}

function launchBrowser(browserPath, profileDir) {
  return spawn(browserPath, [
    `--remote-debugging-port=${REMOTE_DEBUGGING_PORT}`,
    `--user-data-dir=${profileDir}`,
    `--load-extension=${EXTENSION_ROOT.replace(/\\/g, "/")}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-popup-blocking",
    "--window-size=1200,900",
    "about:blank"
  ], { stdio: "ignore" });
}

async function connectToFirstPage() {
  const targets = await waitForJson(`http://127.0.0.1:${REMOTE_DEBUGGING_PORT}/json/list`);
  const target = targets.find((candidate) => candidate.type === "page");
  assert(target, "No page target found.");
  return connect(target.webSocketDebuggerUrl);
}

async function newPage(url) {
  const endpoint = `http://127.0.0.1:${REMOTE_DEBUGGING_PORT}/json/new?${encodeURIComponent(url)}`;
  const response = await fetch(endpoint, { method: "PUT" });
  assert(response.ok, `Failed to create target for ${url}: ${response.status} ${response.statusText}`);
  const target = await response.json();
  return connect(target.webSocketDebuggerUrl);
}

async function waitForExtensionWorker() {
  const started = Date.now();
  let workerUrls = [];

  while (Date.now() - started < START_TIMEOUT_MS) {
    const targets = await waitForJson(`http://127.0.0.1:${REMOTE_DEBUGGING_PORT}/json/list`);
    const workers = targets.filter((target) =>
      target.type === "service_worker" &&
      target.url.startsWith("chrome-extension://")
    );
    workerUrls = workers.map((worker) => worker.url);

    for (const worker of workers) {
      if (await getWorkerExtensionName(worker) === "Reddit Scroll Limiter") {
        return worker;
      }
    }

    await sleep(250);
  }

  throw new Error(
    `The Reddit Scroll Limiter service worker did not load (extension workers found: ${workerUrls.join(", ") || "none"}). ` +
    "Branded Chrome and recent Playwright Chromium builds ignore --load-extension; set RSL_BROWSER_PATH to a Chromium build that honors it."
  );
}

async function getWorkerExtensionName(worker) {
  let session = null;

  try {
    session = await connect(worker.webSocketDebuggerUrl);
    return await Promise.race([
      session.evaluate("chrome.runtime.getManifest().name"),
      sleep(2000).then(() => "")
    ]);
  } catch {
    return "";
  } finally {
    session?.close();
  }
}

function connect(webSocketUrl) {
  const ws = new WebSocket(webSocketUrl);
  const pending = new Map();
  const listeners = new Map();
  let nextId = 1;

  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);

    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);

      if (message.error) {
        reject(new Error(JSON.stringify(message.error)));
      } else {
        resolve(message.result);
      }

      return;
    }

    for (const callback of listeners.get(message.method) || []) {
      callback(message.params);
    }
  });

  return new Promise((resolve, reject) => {
    ws.addEventListener("open", () => {
      resolve({
        send(method, params = {}) {
          const id = nextId;
          nextId += 1;
          ws.send(JSON.stringify({ id, method, params }));

          return new Promise((resolveSend, rejectSend) => {
            pending.set(id, { resolve: resolveSend, reject: rejectSend });
          });
        },
        evaluate(expression) {
          return this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }).then((result) => {
            if (result.exceptionDetails) {
              throw new Error(result.exceptionDetails.text || "Runtime.evaluate failed");
            }

            return result.result.value;
          });
        },
        on(method, callback) {
          listeners.set(method, [...(listeners.get(method) || []), callback]);
        },
        waitFor(method, timeoutMs = 10000) {
          return new Promise((resolveEvent, rejectEvent) => {
            const timer = setTimeout(() => {
              const callbacks = listeners.get(method) || [];
              listeners.set(method, callbacks.filter((callback) => callback !== listener));
              rejectEvent(new Error(`Timed out waiting for ${method}`));
            }, timeoutMs);

            function listener(params) {
              clearTimeout(timer);
              const callbacks = listeners.get(method) || [];
              listeners.set(method, callbacks.filter((callback) => callback !== listener));
              resolveEvent(params);
            }

            listeners.set(method, [...(listeners.get(method) || []), listener]);
          });
        },
        close() {
          ws.close();
        }
      });
    });
    ws.addEventListener("error", reject);
  });
}

async function waitForJson(url, timeoutMs = START_TIMEOUT_MS) {
  const started = Date.now();
  let lastError = null;

  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return response.json();
      }
      lastError = new Error(`${response.status} ${response.statusText}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(250);
  }

  throw lastError || new Error(`Timed out fetching ${url}`);
}

function extractExtensionId(url) {
  const match = url.match(/^chrome-extension:\/\/([^/]+)/);
  assert(match, `Could not extract extension ID from ${url}`);
  return match[1];
}

function randomPort() {
  return 40000 + Math.floor(Math.random() * 20000);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}
