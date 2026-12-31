const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const EXTENSION_ROOT = path.resolve(process.env.RSL_EXTENSION_ROOT || PROJECT_ROOT);
const ARTIFACTS_DIR = path.resolve(process.env.RSL_ARTIFACTS_DIR || path.join(PROJECT_ROOT, "artifacts"));
const REMOTE_DEBUGGING_PORT = Number(process.env.RSL_DEBUG_PORT || randomPort());
const START_TIMEOUT_MS = 15000;
const EXTENSION_NAME = "Reddit Scroll Limiter";
const POPUP_WIDTH = 320;
const POPUP_MAX_HEIGHT = 600;
// The blocker runs against a synthetic feed served at a real Reddit URL, so the
// manifest's content script injects as it would on reddit.com. Live Reddit now
// redirects logged-out automation to /login, where the limiter never starts.
const FIXTURE_ORIGIN = "https://www.reddit.com";
const BREAK_LINK_URL = "https://example.com/todo";
const STORE_URL = "https://chromewebstore.google.com/detail/reddit-scroll-limiter/bcopejcpidfjbmljckhagbildkhfkemb";
const DEFAULT_TEST_SETTINGS = {
  postLimit: 100,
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
  subredditMode: "all",
  subredditAllowlist: [],
  subredditBlocklist: [],
  warningEnabled: true,
  warningThresholdPercent: 80,
  breakLinkUrl: "",
  breakLinkLabel: ""
};

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
});

async function main() {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

  const browserPath = resolveBrowserPath();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-ui-smoke-"));
  const browser = launchBrowser(browserPath, profileDir);

  try {
    await waitForJson(`http://127.0.0.1:${REMOTE_DEBUGGING_PORT}/json/version`, START_TIMEOUT_MS);
    const worker = await waitForExtensionWorker();
    const extensionId = extractExtensionId(worker.url);

    await setExtensionStorage(extensionId);
    const popup = await testPopupUi(extensionId);
    await setExtensionStorage(extensionId);
    const light = await testLightBlocker();
    await setExtensionStorage(extensionId, { breakLinkUrl: BREAK_LINK_URL });
    const dark = await testDarkBlockerWithBreakLink();

    console.log(JSON.stringify({
      ok: true,
      browserPath,
      extensionId,
      screenshots: [...popup.screenshots, light.screenshot, dark.screenshot],
      checks: [
        "popup fits 320x600 with no scroll in the default state",
        "rate and report links are visible and open the store listing in a new tab",
        "save confirmation appears in the heading of the changed section, inside the viewport",
        "listed feeds stay visible and keep their value in every mode",
        "reset session needs a second click",
        "break link rejects non-http(s) input inline and saves a valid URL",
        "dialog mounts in a shadow root that page CSS cannot restyle",
        "dialog states the end time once, as a live countdown",
        "dialog buttons answer hover",
        "escape and wheel cannot hide the dialog",
        "return button clears the dialog and scrolls back up",
        "space typed in a page input does not re-block; space on the page does",
        "dialog matches a dark page",
        "break link button is primary and navigates the tab"
      ]
    }, null, 2));
  } finally {
    browser.kill();
    await sleep(1000);
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {}
  }
}

async function testPopupUi(extensionId) {
  const page = await newPage(`chrome-extension://${extensionId}/popup/popup.html`);
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await setViewport(page, POPUP_WIDTH, POPUP_MAX_HEIGHT);
  await waitForLoad(page);
  await sleep(500);

  const initial = await page.evaluate(`(() => {
    const value = (id) => document.getElementById(id)?.value;
    const checked = (id) => document.getElementById(id)?.checked;
    const visible = (id) => {
      const element = document.getElementById(id);
      return Boolean(element) && element.getClientRects().length > 0;
    };
    const bottom = (id) => Math.round(document.getElementById(id).getBoundingClientRect().bottom);
    const link = (id) => {
      const element = document.getElementById(id);
      return { visible: visible(id), href: element.href, target: element.target };
    };
    return {
      title: document.querySelector("h1")?.textContent || "",
      width: Math.round(document.body.getBoundingClientRect().width),
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      switchInHeader: Boolean(document.querySelector("header #enabled")),
      bottoms: { enabled: bottom("enabled"), resetBtn: bottom("resetBtn"), lockoutMinutes: bottom("lockoutMinutes"), rateLink: bottom("rateLink"), reportLink: bottom("reportLink") },
      links: { rate: link("rateLink"), report: link("reportLink") },
      applyButtonPresent: Boolean(document.getElementById("applyBtn")),
      primaryButtons: document.querySelectorAll(".primary-button").length,
      openGroups: document.querySelectorAll("details[open]").length,
      limit: value("postLimit"),
      slider: value("postLimitSlider"),
      enabled: checked("enabled"),
      lockoutMinutes: value("lockoutMinutes"),
      resetAfterMinutes: value("resetAfterMinutes"),
      limitMode: value("limitMode"),
      timeLimitMinutes: value("timeLimitMinutes"),
      pauseTimerWhenTabHidden: checked("pauseTimerWhenTabHidden"),
      subredditMode: value("subredditMode"),
      subredditList: value("subredditList"),
      warningEnabled: checked("warningEnabled"),
      warningThresholdPercent: value("warningThresholdPercent"),
      snoozeEnabled: checked("snoozeEnabled"),
      snoozePostCount: value("snoozePostCount"),
      snoozeMinutes: value("snoozeMinutes"),
      snoozeLimitPerSession: value("snoozeLimitPerSession"),
      breakLinkUrl: value("breakLinkUrl"),
      resetText: document.getElementById("resetBtn")?.textContent || "",
      postLimitVisible: visible("postLimitPanel"),
      timeLimitHidden: document.getElementById("timeLimitField").hidden,
      listedFeedsHidden: document.getElementById("listedFeedsField").hidden,
      listHint: document.getElementById("subredditListHint").textContent,
      sessionStatusPanelHidden: document.getElementById("sessionStatusPanel").hidden,
      summaries: {
        snooze: document.getElementById("snoozeSummary").textContent,
        feedRules: document.getElementById("feedRulesSummary").textContent,
        warning: document.getElementById("warningSummary").textContent,
        breakLink: document.getElementById("breakLinkSummary").textContent
      }
    };
  })()`);

  assert(initial.title === "Reddit Scroll Limiter", "Popup heading is missing.");
  assert(initial.width === POPUP_WIDTH, `Expected popup width ${POPUP_WIDTH}px, got ${initial.width}px.`);
  assert(initial.scrollWidth <= POPUP_WIDTH, "Popup has horizontal overflow.");
  assert(initial.scrollHeight <= POPUP_MAX_HEIGHT, `Default popup needs ${initial.scrollHeight}px, more than Chrome's ${POPUP_MAX_HEIGHT}px popup limit.`);
  assert(Object.values(initial.bottoms).every((bottom) => bottom <= POPUP_MAX_HEIGHT), `Controls sit below the fold: ${JSON.stringify(initial.bottoms)}.`);
  for (const [name, href] of [["rate", `${STORE_URL}/reviews`], ["report", `${STORE_URL}/support`]]) {
    const link = initial.links[name];
    assert(link.visible && link.href === href && link.target === "_blank", `The ${name} link is wrong: ${JSON.stringify(link)}.`);
  }
  assert(initial.switchInHeader, "The on/off switch should sit in the header.");
  assert(!initial.applyButtonPresent, "The apply-and-refresh button should be gone.");
  assert(initial.openGroups === 0, "Disclosures should start closed.");
  assert(initial.limit === "100" && initial.slider === "100", "Popup inputs did not load default limit.");
  assert(initial.enabled === true, "Popup enabled switch did not default to on.");
  assert(initial.lockoutMinutes === "30", "Popup break length did not default to 30.");
  assert(initial.resetAfterMinutes === "30", "Popup reset window did not default to 30.");
  assert(initial.limitMode === "posts", "Popup limit mode did not default to posts.");
  assert(initial.timeLimitMinutes === "30", "Popup time limit did not default to 30.");
  assert(initial.pauseTimerWhenTabHidden === true, "Popup pause-timer toggle did not default to true.");
  assert(initial.subredditMode === "all", "Popup subreddit mode did not default to all.");
  assert(initial.subredditList === "", "Popup listed-feed input should default to empty.");
  assert(initial.warningEnabled === true, "Popup warning toggle did not default to true.");
  assert(initial.warningThresholdPercent === "80", "Popup warning threshold did not default to 80.");
  assert(initial.snoozeEnabled === true, "Popup snooze toggle did not default to true.");
  assert(initial.snoozePostCount === "5", "Popup snooze post count did not default to 5.");
  assert(initial.snoozeMinutes === "5", "Popup snooze length did not default to 5.");
  assert(initial.snoozeLimitPerSession === "1", "Popup snooze limit did not default to 1.");
  assert(initial.breakLinkUrl === "", "Popup break link should default to empty.");
  assert(initial.resetText === "Reset session", `Unexpected reset button text: ${initial.resetText}.`);
  assert(initial.postLimitVisible && initial.timeLimitHidden, "Posts mode should show the post limit and hide the time limit.");
  assert(!initial.listedFeedsHidden, "Listed feeds should stay available while every feed is limited.");
  assert(initial.listHint.startsWith("Used once you pick"), `All-mode hint is wrong: ${initial.listHint}.`);
  assert(initial.sessionStatusPanelHidden, "Session status should be hidden with no active break or snooze.");
  assert(
    JSON.stringify(initial.summaries) === JSON.stringify({ snooze: "5 posts, 1 per session", feedRules: "All feeds", warning: "At 80%", breakLink: "None" }),
    `Disclosure summaries do not show the current values: ${JSON.stringify(initial.summaries)}.`
  );

  const screenshots = [await capturePopup(page, "popup-default.png")];

  await page.evaluate(`(() => {
    const select = document.getElementById("lockoutMinutes");
    select.focus();
    select.value = "45";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await sleep(400);

  const saved = await page.evaluate(`(() => {
    const badge = document.getElementById("savedBadge");
    const rect = badge.getBoundingClientRect();
    return {
      opacity: getComputedStyle(badge).opacity,
      text: badge.textContent,
      inBreakSection: Boolean(badge.closest("[aria-labelledby='break-heading']")),
      top: rect.top,
      bottom: rect.bottom,
      right: rect.right,
      announced: document.getElementById("status").textContent
    };
  })()`);
  assert(saved.opacity === "1" && saved.text === "Saved", `Save confirmation is not showing: ${JSON.stringify(saved)}.`);
  assert(saved.inBreakSection, "Save confirmation should appear in the section the user changed.");
  assert(saved.top >= 0 && saved.bottom <= POPUP_MAX_HEIGHT && saved.right <= POPUP_WIDTH, `Save confirmation is outside the popup viewport: ${JSON.stringify(saved)}.`);
  assert(saved.announced === "Break length saved: 45 minutes", `Screen-reader status is wrong: ${saved.announced}.`);
  screenshots.push(await capturePopup(page, "popup-saved.png"));

  for (const [id, file] of [
    ["snoozeGroup", "popup-snooze-open.png"],
    ["feedRulesGroup", "popup-feed-rules-open.png"],
    ["warningGroup", "popup-warning-open.png"],
    ["breakLinkGroup", "popup-break-link-open.png"]
  ]) {
    await page.evaluate(`(() => {
      for (const group of document.querySelectorAll("details")) group.open = group.id === ${JSON.stringify(id)};
    })()`);
    await sleep(100);
    screenshots.push(await capturePopup(page, file));
  }

  await page.evaluate(`(() => {
    const input = document.getElementById("breakLinkUrl");
    input.value = "javascript:alert(1)";
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await sleep(300);
  const rejected = await page.evaluate(`new Promise((resolve) => {
    chrome.storage.sync.get(["breakLinkUrl"], (stored) => {
      const error = document.getElementById("breakLinkError");
      resolve({
        stored: stored.breakLinkUrl,
        errorVisible: !error.hidden && error.getClientRects().length > 0,
        errorText: error.textContent,
        invalid: document.getElementById("breakLinkUrl").getAttribute("aria-invalid")
      });
    });
  })`);
  assert(rejected.stored === "", `A javascript: URL was saved: ${rejected.stored}.`);
  assert(rejected.errorVisible && rejected.invalid === "true", `Invalid break link did not show an inline error: ${JSON.stringify(rejected)}.`);
  screenshots.push(await capturePopup(page, "popup-break-link-error.png"));

  await page.evaluate(`(() => {
    const input = document.getElementById("breakLinkUrl");
    input.value = "example.com";
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await sleep(300);
  const bareHost = await page.evaluate(`new Promise((resolve) => chrome.storage.sync.get(["breakLinkUrl"], resolve))`);
  assert(bareHost.breakLinkUrl === "", "A URL without http(s):// should be rejected.");

  await page.evaluate(`(() => {
    const input = document.getElementById("breakLinkUrl");
    input.value = ${JSON.stringify(BREAK_LINK_URL)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await sleep(400);
  const accepted = await page.evaluate(`new Promise((resolve) => {
    chrome.storage.sync.get(["breakLinkUrl"], (stored) => resolve({
      stored: stored.breakLinkUrl,
      errorHidden: document.getElementById("breakLinkError").hidden,
      summary: document.getElementById("breakLinkSummary").textContent
    }));
  })`);
  assert(accepted.stored === BREAK_LINK_URL, `Valid break link was not saved: ${accepted.stored}.`);
  assert(accepted.errorHidden, "The break link error should clear after a valid URL.");
  assert(accepted.summary === "example.com", `Break link summary should name the host: ${accepted.summary}.`);

  await page.evaluate(`new Promise((resolve) => {
    chrome.storage.local.set({
      redditScrollLimiterState: {
        globalLockedUntil: Date.now() + 30 * 60000,
        lastKnownRoute: {
          key: "subreddit:popular",
          label: "r/popular",
          href: "https://www.reddit.com/r/popular/",
          updatedAt: Date.now()
        },
        routes: {
          "subreddit:popular": {
            seenPostIds: ["link_a"],
            viewedPostCount: 1,
            sessionStartedAt: Date.now(),
            lastActivityAt: Date.now(),
            activeSeconds: 0,
            snoozedUntil: Date.now() + 5 * 60000,
            postSnoozeAllowance: 5,
            snoozesUsed: 1
          }
        }
      }
    }, resolve);
  })`);
  await sleep(500);

  const seededStatus = await page.evaluate(`(() => ({
    panelHidden: document.getElementById("sessionStatusPanel").hidden,
    breakText: document.getElementById("breakStatus").textContent,
    snoozeText: document.getElementById("snoozeStatus").textContent
  }))()`);
  assert(seededStatus.panelHidden === false, "Popup did not reveal session status for an active break or snooze.");
  assert(seededStatus.breakText.includes("Break active until"), "Popup did not render seeded break status.");
  assert(seededStatus.snoozeText.includes("Snoozed until"), "Popup did not render seeded snooze status.");

  await page.evaluate(`(() => {
    const change = (id, value) => {
      const element = document.getElementById(id);
      if (typeof value === "boolean") element.checked = value; else element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    };
    change("limitMode", "time");
    change("timeLimitMinutes", "45");
    change("snoozePostCount", "10");
    change("snoozeMinutes", "10");
    change("pauseTimerWhenTabHidden", false);
    change("subredditMode", "only_listed");
    change("subredditList", "r/popular, Popular, AskReddit, home");
    change("warningEnabled", false);
    change("warningThresholdPercent", "90");
  })()`);
  await sleep(700);

  const stored = await page.evaluate(`new Promise((resolve) => chrome.storage.sync.get(null, resolve))`);
  assert(stored.limitMode === "time", "Limit mode control did not persist.");
  assert(stored.timeLimitMinutes === 45, "Time limit control did not persist.");
  assert(stored.snoozePostCount === 10, "Snooze post count control did not persist.");
  assert(stored.snoozeMinutes === 10, "Snooze minute control did not persist.");
  assert(stored.pauseTimerWhenTabHidden === false, "Pause-timer toggle did not persist.");
  assert(stored.subredditMode === "only_listed", "Subreddit mode did not persist.");
  assert(
    JSON.stringify(stored.subredditAllowlist) === JSON.stringify(["popular", "askreddit", "home"]),
    `Subreddit allowlist did not normalize correctly: ${JSON.stringify(stored.subredditAllowlist)}.`
  );
  assert(stored.warningEnabled === false, "Warning toggle did not persist.");
  assert(stored.warningThresholdPercent === 90, "Warning threshold did not persist.");

  const timeVisibility = await page.evaluate(`(() => ({
    postLimitPanelHidden: document.getElementById("postLimitPanel").hidden,
    timeLimitFieldHidden: document.getElementById("timeLimitField").hidden,
    pauseTimerFieldHidden: document.getElementById("pauseTimerField").hidden,
    snoozePostsFieldHidden: document.getElementById("snoozePostsField").hidden,
    snoozeMinutesFieldHidden: document.getElementById("snoozeMinutesField").hidden,
    snoozeSummary: document.getElementById("snoozeSummary").textContent,
    feedRulesSummary: document.getElementById("feedRulesSummary").textContent,
    warningSummary: document.getElementById("warningSummary").textContent
  }))()`);
  assert(timeVisibility.postLimitPanelHidden === true, "Post limit controls should be hidden in time mode.");
  assert(timeVisibility.timeLimitFieldHidden === false, "Time limit controls should be visible in time mode.");
  assert(timeVisibility.pauseTimerFieldHidden === false, "Pause-timer controls should be visible in time mode.");
  assert(timeVisibility.snoozePostsFieldHidden === true, "Post snooze controls should be hidden in time mode.");
  assert(timeVisibility.snoozeMinutesFieldHidden === false, "Minute snooze controls should be visible in time mode.");
  assert(timeVisibility.snoozeSummary === "10 minutes, 1 per session", `Snooze summary did not follow the change: ${timeVisibility.snoozeSummary}.`);
  assert(timeVisibility.feedRulesSummary === "Only listed (3)", `Feed rules summary did not follow the change: ${timeVisibility.feedRulesSummary}.`);
  assert(timeVisibility.warningSummary === "Off", `Warning summary did not follow the change: ${timeVisibility.warningSummary}.`);

  // Each mode keeps its own list: switching modes must never copy one list into the other.
  const listAcrossModes = [];
  const steps = [
    { mode: "all", shows: "popular, askreddit, home" },
    { mode: "exclude_listed", shows: "", type: "news" },
    { mode: "all", shows: "news" },
    { mode: "only_listed", shows: "popular, askreddit, home" },
    { mode: "exclude_listed", shows: "news" }
  ];
  for (const step of steps) {
    await page.evaluate(`(() => {
      const select = document.getElementById("subredditMode");
      select.value = ${JSON.stringify(step.mode)};
      select.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await sleep(400);
    const shown = await page.evaluate(`document.getElementById("subredditList").value`);
    if (step.type) {
      await page.evaluate(`(() => {
        const input = document.getElementById("subredditList");
        input.value = ${JSON.stringify(step.type)};
        input.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
      await sleep(400);
    }
    listAcrossModes.push(await page.evaluate(`new Promise((resolve) => {
      chrome.storage.sync.get(["subredditAllowlist", "subredditBlocklist"], (stored) => resolve({
        mode: ${JSON.stringify(step.mode)},
        expected: ${JSON.stringify(step.shows)},
        shown: ${JSON.stringify(shown)},
        hidden: document.getElementById("listedFeedsField").hidden,
        hint: document.getElementById("subredditListHint").textContent,
        summary: document.getElementById("feedRulesSummary").textContent,
        allowlist: stored.subredditAllowlist,
        blocklist: stored.subredditBlocklist || []
      }));
    })`));
  }
  for (const [index, step] of listAcrossModes.entries()) {
    assert(!step.hidden, `Listed feeds should stay visible in ${step.mode} mode.`);
    assert(step.shown === step.expected, `Listed feeds showed the wrong list in ${step.mode} mode: ${JSON.stringify(step)}.`);
    assert(JSON.stringify(step.allowlist) === JSON.stringify(["popular", "askreddit", "home"]), `The stored allowlist changed in ${step.mode} mode: ${JSON.stringify(step)}.`);
    const blocklist = index === 0 ? [] : ["news"];
    assert(JSON.stringify(step.blocklist) === JSON.stringify(blocklist), `The stored blocklist changed in ${step.mode} mode: ${JSON.stringify(step)}.`);
  }
  assert(listAcrossModes[0].hint === "Used once you pick Only limit or Do not limit listed feeds.", `All-mode hint is wrong: ${listAcrossModes[0].hint}.`);
  assert(listAcrossModes[0].summary === "All feeds (3 listed)", `All-mode summary should show the mode and count: ${listAcrossModes[0].summary}.`);
  assert(listAcrossModes[1].summary === "All except listed (1)", `Exclude-mode summary is wrong: ${listAcrossModes[1].summary}.`);

  await page.evaluate(`(() => {
    const mode = document.getElementById("limitMode");
    mode.value = "posts";
    mode.dispatchEvent(new Event("change", { bubbles: true }));
    const input = document.getElementById("postLimit");
    input.value = "10";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    document.getElementById("resetBtn").click();
  })()`);
  await sleep(700);

  const afterFirstClick = await page.evaluate(`new Promise((resolve) => {
    chrome.storage.local.get(["redditScrollLimiterState"], (items) => resolve({
      text: document.getElementById("resetBtn").textContent,
      globalLockedUntil: items.redditScrollLimiterState?.globalLockedUntil || null
    }));
  })`);
  assert(afterFirstClick.text === "Confirm reset", `First reset click should ask for confirmation, got "${afterFirstClick.text}".`);
  assert(afterFirstClick.globalLockedUntil !== null, "One click must not reset the session.");

  await page.evaluate(`document.getElementById("resetBtn").click()`);
  await sleep(700);

  const afterReset = await page.evaluate(`new Promise((resolve) => {
    chrome.storage.local.get(["redditScrollLimiterState"], (items) => {
      const state = items.redditScrollLimiterState || {};
      resolve({
        limit: document.getElementById("postLimit").value,
        slider: document.getElementById("postLimitSlider").value,
        text: document.getElementById("resetBtn").textContent,
        globalLockedUntil: state.globalLockedUntil || null,
        routeSession: state.routes?.["subreddit:popular"] || {}
      });
    });
  })`);
  assert(afterReset.limit === "10" && afterReset.slider === "10", "Session reset should not change the post limit.");
  assert(afterReset.text === "Session reset", `Reset button should confirm the reset, got "${afterReset.text}".`);
  assert(afterReset.globalLockedUntil === null, "Session reset did not clear the active break.");
  assert(Array.isArray(afterReset.routeSession.seenPostIds) && afterReset.routeSession.seenPostIds.length === 0, "Session reset did not clear viewed posts.");
  assert(afterReset.routeSession.postSnoozeAllowance === 0, "Session reset did not clear post snooze allowance.");

  await page.closeTab();
  return { screenshots };
}

async function testLightBlocker() {
  const page = await openFixtureTab();
  await loadFixtureFeed(page, "light");
  const dialog = await readDialog(page);

  assert(dialog.present, "Blocker overlay did not appear.");
  assert(dialog.inShadowRoot, "The dialog should render inside a shadow root.");
  assert(!dialog.warningPresent, "Warning toast remained visible after blocker appeared.");
  assert(dialog.blocked && dialog.htmlBlocked, "Blocker classes were not applied.");
  assert(dialog.bodyOverflow === "hidden" && dialog.htmlOverflow === "hidden", "Page scroll was not locked.");
  assert(dialog.theme === "light", `A light page should get the light dialog, got ${dialog.theme}.`);
  assert(dialog.surfaceLuminance > 0.8, `Light dialog surface is not light: ${dialog.surface}.`);
  assert(dialog.title === "Time for a break", `Blocker title is wrong: ${dialog.title}.`);
  assert(dialog.titleWeight === "700" && dialog.titleColor !== "rgb(255, 0, 0)", `Page CSS leaked into the dialog title: weight ${dialog.titleWeight}, color ${dialog.titleColor}.`);
  assert(dialog.titleFont.includes("system-ui"), `Dialog title fell back to the browser default font: ${dialog.titleFont}.`);
  assert(dialog.buttonBackgrounds.every((color) => color !== "rgb(0, 255, 0)"), "Page CSS leaked into the dialog buttons.");
  assert(dialog.message === "You've scrolled through 100 posts.", `Blocker count text is wrong: ${dialog.message}.`);
  assert(/^Feeds reopen in \d{1,2}:\d{2}$/.test(dialog.countdown), `Blocker countdown is wrong: ${dialog.countdown}.`);
  assert(!/Come back in|paused until/.test(dialog.text), `The dialog states the end time more than once: ${dialog.text}.`);
  assert(JSON.stringify(dialog.buttons) === JSON.stringify(["Return to viewed posts", "Allow 5 more posts"]), `Blocker actions are wrong: ${JSON.stringify(dialog.buttons)}.`);
  assert(JSON.stringify(dialog.primary) === JSON.stringify(["Return to viewed posts"]), `Expected one primary action: ${JSON.stringify(dialog.primary)}.`);
  assert(dialog.focused === "Return to viewed posts", `Primary blocker button was not focused: ${dialog.focused}.`);
  assert(dialog.minButtonHeight >= 40, `Dialog buttons are shorter than 40px: ${dialog.minButtonHeight}.`);
  assert(dialog.hostRect.x === 0 && dialog.hostRect.y === 0, "Overlay is not anchored to the viewport origin.");
  assert(dialog.hostRect.width >= dialog.viewport.width - 2 && dialog.hostRect.height >= dialog.viewport.height - 2, `Overlay does not cover the viewport: ${JSON.stringify(dialog)}.`);
  assert(dialog.dialogWidth <= 440, "Blocker dialog is wider than intended.");

  await sleep(1300);
  const laterCountdown = await page.evaluate(`document.getElementById("reddit-scroll-limiter-overlay").shadowRoot.querySelector(".countdown").textContent`);
  assert(laterCountdown !== dialog.countdown, `The countdown did not tick: ${laterCountdown}.`);

  const secondary = dialog.buttonCenters[1];
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: secondary.x, y: secondary.y });
  await sleep(300);
  const hoveredBackground = await page.evaluate(`getComputedStyle(document.getElementById("reddit-scroll-limiter-overlay").shadowRoot.querySelectorAll("button")[1]).backgroundColor`);
  assert(hoveredBackground !== dialog.buttonBackgrounds[1], `Secondary button did not answer hover: ${hoveredBackground}.`);
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
  await sleep(300);

  const screenshot = path.join(ARTIFACTS_DIR, "dialog-light.png");
  await captureScreenshot(page, screenshot);

  await pressKey(page, "Escape", "Escape", 27);
  await page.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 600, y: 450, deltaY: 300, deltaX: 0 });
  await sleep(500);
  assert(await overlayPresent(page), "Escape or the wheel removed the blocker.");

  await page.evaluate(`document.getElementById("reddit-scroll-limiter-overlay").shadowRoot.querySelector("button").click()`);
  await sleep(1200);

  const cleared = await page.evaluate(`(() => ({
    overlayPresent: Boolean(document.getElementById("reddit-scroll-limiter-overlay")),
    blocked: document.body.classList.contains("reddit-scroll-limiter-blocked"),
    scrollY: window.scrollY
  }))()`);
  assert(!cleared.overlayPresent && !cleared.blocked, "Return button did not clear the blocker.");
  assert(cleared.scrollY < 25600, `Return button did not move back up the feed: ${cleared.scrollY}.`);

  await page.evaluate(`document.getElementById("rsl-test-search").focus()`);
  await pressKey(page, " ", "Space", 32, " ");
  await pressKey(page, "ArrowDown", "ArrowDown", 40);
  await sleep(500);
  const typed = await page.evaluate(`(() => ({
    value: document.getElementById("rsl-test-search").value,
    overlayPresent: Boolean(document.getElementById("reddit-scroll-limiter-overlay"))
  }))()`);
  assert(typed.value === " ", `Space did not reach the search box: ${JSON.stringify(typed.value)}.`);
  assert(!typed.overlayPresent, "Typing in a page input brought the blocker back.");

  await page.evaluate(`document.activeElement.blur()`);
  await pressKey(page, " ", "Space", 32);
  await sleep(500);
  assert(await overlayPresent(page), "Space on the page should bring the blocker back after returning to viewed posts.");

  await page.closeTab();
  return { screenshot };
}

async function testDarkBlockerWithBreakLink() {
  const page = await openFixtureTab();
  await loadFixtureFeed(page, "dark");
  const dialog = await readDialog(page);

  assert(dialog.present, "Blocker overlay did not appear on the dark page.");
  assert(dialog.theme === "dark", `A dark page should get the dark dialog, got ${dialog.theme}.`);
  assert(dialog.surfaceLuminance < 0.2, `Dark dialog surface is not dark: ${dialog.surface}.`);
  assert(dialog.titleLuminance > 0.8, `Dark dialog title is not readable: ${dialog.titleColor}.`);
  assert(dialog.message === "You've scrolled through 100 posts.", `Dark blocker count text is wrong: ${dialog.message}.`);
  assert(
    JSON.stringify(dialog.buttons) === JSON.stringify(["Go to example.com", "Return to viewed posts", "Allow 5 more posts"]),
    `Break link actions are wrong: ${JSON.stringify(dialog.buttons)}.`
  );
  assert(JSON.stringify(dialog.primary) === JSON.stringify(["Go to example.com"]), `The break link should be the one primary action: ${JSON.stringify(dialog.primary)}.`);
  assert(dialog.focused === "Go to example.com", `Break link button was not focused: ${dialog.focused}.`);

  const screenshot = path.join(ARTIFACTS_DIR, "dialog-dark.png");
  await captureScreenshot(page, screenshot);

  await page.evaluate(`document.getElementById("reddit-scroll-limiter-overlay").shadowRoot.querySelector("button.primary").click()`);
  await sleep(2000);
  const href = await page.evaluate("location.href");
  assert(href === BREAK_LINK_URL, `Break link did not navigate the tab: ${href}.`);

  await page.closeTab();
  return { screenshot };
}

async function openFixtureTab() {
  const page = await newPage("about:blank");
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await setViewport(page, 1200, 900);
  await page.send("Fetch.enable", {
    patterns: [
      { urlPattern: `${FIXTURE_ORIGIN}/*`, requestStage: "Request" },
      { urlPattern: "https://example.com/*", requestStage: "Request" }
    ]
  });
  page.on("Fetch.requestPaused", ({ requestId, request }) => {
    const url = new URL(request.url);
    const html = url.hostname === "example.com"
      ? "<!DOCTYPE html><title>Break link target</title><p>Break link target</p>"
      : url.pathname === "/" ? buildFixtureFeed(url.searchParams.get("theme")) : "";
    page.send("Fetch.fulfillRequest", {
      requestId,
      responseCode: html ? 200 : 404,
      responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
      body: Buffer.from(html).toString("base64")
    });
  });
  return page;
}

function buildFixtureFeed(theme) {
  const dark = theme === "dark";
  const posts = Array.from({ length: 112 }, (_, index) => {
    const id = (index + 1).toString(36);
    return `<article aria-label="Test Reddit post ${index + 1}"><h3>Test post ${index + 1}</h3><a href="/r/test/comments/${id}/test_post_${index + 1}">Comments</a></article>`;
  }).join("");

  // The h2 and button rules stand in for Reddit's page CSS, which used to leak into the dialog.
  return `<!DOCTYPE html><html><head><title>Fixture feed</title><style>
    body { margin: 0; background: ${dark ? "#0e1113" : "#ffffff"}; color: ${dark ? "#eef1f3" : "#0f1a1c"}; font-family: sans-serif; }
    header { position: fixed; top: 0; left: 0; right: 0; z-index: 10; padding: 8px 20px; background: inherit; }
    main { padding: 60px 20px 20px; }
    article { display: block; height: 220px; margin: 0 0 20px; padding: 16px; border: 1px solid #8884; background: ${dark ? "#181c1f" : "#f6f7f8"}; }
    h2 { font-weight: 300 !important; color: red !important; }
    button { background: lime !important; }
  </style></head><body><header><input id="rsl-test-search" type="search" placeholder="Search Reddit"></header><main>${posts}</main></body></html>`;
}

async function loadFixtureFeed(page, theme) {
  await page.send("Page.navigate", { url: `${FIXTURE_ORIGIN}/?theme=${theme}` });
  await waitForLoad(page);
  await sleep(1500);
  await page.evaluate(`new Promise((resolve) => {
    let y = 0;
    const timer = setInterval(() => {
      y += 260;
      window.scrollTo(0, y);
      if (document.getElementById("reddit-scroll-limiter-overlay") || y > document.documentElement.scrollHeight) {
        clearInterval(timer);
        setTimeout(resolve, 900);
      }
    }, 35);
  })`);
}

function readDialog(page) {
  return page.evaluate(`(() => {
    const host = document.getElementById("reddit-scroll-limiter-overlay");
    const root = host?.shadowRoot;
    const dialog = root?.querySelector("[role=dialog]");
    const buttons = Array.from(root?.querySelectorAll("button") || []);
    const hostRect = host?.getBoundingClientRect();
    const surface = dialog ? getComputedStyle(dialog).backgroundColor : "";
    const luminance = (color) => {
      const [r, g, b] = (color.match(/\\d+/g) || [0, 0, 0]).map(Number);
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    };
    const title = root?.querySelector("h2");
    return {
      present: Boolean(host),
      inShadowRoot: Boolean(dialog) && !document.querySelector("[role=dialog]"),
      warningPresent: Boolean(document.getElementById("reddit-scroll-limiter-warning")),
      blocked: document.body.classList.contains("reddit-scroll-limiter-blocked"),
      htmlBlocked: document.documentElement.classList.contains("reddit-scroll-limiter-blocked"),
      bodyOverflow: getComputedStyle(document.body).overflow,
      htmlOverflow: getComputedStyle(document.documentElement).overflow,
      theme: host?.dataset.theme,
      surface,
      surfaceLuminance: luminance(surface),
      text: dialog?.innerText || "",
      title: title?.textContent || "",
      titleWeight: title ? getComputedStyle(title).fontWeight : "",
      titleColor: title ? getComputedStyle(title).color : "",
      titleLuminance: luminance(title ? getComputedStyle(title).color : ""),
      titleFont: title ? getComputedStyle(title).fontFamily : "",
      message: root?.querySelector(".message")?.textContent || "",
      countdown: root?.querySelector(".countdown")?.textContent || "",
      buttons: buttons.map((button) => button.textContent),
      primary: buttons.filter((button) => button.classList.contains("primary")).map((button) => button.textContent),
      buttonBackgrounds: buttons.map((button) => getComputedStyle(button).backgroundColor),
      buttonCenters: buttons.map((button) => {
        const rect = button.getBoundingClientRect();
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
      }),
      minButtonHeight: Math.min(...buttons.map((button) => button.getBoundingClientRect().height)),
      focused: root?.activeElement?.textContent || "",
      viewport: { width: document.documentElement.clientWidth, height: window.innerHeight },
      hostRect: hostRect && { x: Math.round(hostRect.x), y: Math.round(hostRect.y), width: Math.round(hostRect.width), height: Math.round(hostRect.height) },
      dialogWidth: dialog ? Math.round(dialog.getBoundingClientRect().width) : 0
    };
  })()`);
}

function overlayPresent(page) {
  return page.evaluate(`Boolean(document.getElementById("reddit-scroll-limiter-overlay"))`);
}

async function pressKey(page, key, code, keyCode, text) {
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode, ...(text ? { text } : {}) });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
}

async function setExtensionStorage(extensionId, overrides = {}) {
  const page = await newPage(`chrome-extension://${extensionId}/popup/popup.html`);
  await page.send("Runtime.enable");
  await waitForLoad(page);

  const settings = { ...DEFAULT_TEST_SETTINGS, ...overrides };
  await page.evaluate(`new Promise((resolve) => chrome.storage.sync.set(${JSON.stringify(settings)}, resolve))`);
  await page.evaluate(`new Promise((resolve) => chrome.storage.local.clear(resolve))`);
  const stored = await page.evaluate(`new Promise((resolve) => chrome.storage.sync.get(null, resolve))`);
  await page.closeTab();

  for (const [key, value] of Object.entries(settings)) {
    assert(JSON.stringify(stored[key]) === JSON.stringify(value), `Storage setup failed for ${key}: ${JSON.stringify(stored[key])}.`);
  }
}

async function capturePopup(page, fileName) {
  const height = await page.evaluate("document.documentElement.scrollHeight");
  await setViewport(page, POPUP_WIDTH, Math.max(POPUP_MAX_HEIGHT, height));
  const filePath = path.join(ARTIFACTS_DIR, fileName);
  await captureScreenshot(page, filePath);
  await setViewport(page, POPUP_WIDTH, POPUP_MAX_HEIGHT);
  return filePath;
}

function setViewport(page, width, height) {
  return page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
}

async function waitForLoad(page) {
  try {
    await page.waitFor("Page.loadEventFired", 10000);
  } catch {
    await sleep(1000);
  }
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

async function newPage(url) {
  const endpoint = `http://127.0.0.1:${REMOTE_DEBUGGING_PORT}/json/new?${encodeURIComponent(url)}`;
  const response = await fetch(endpoint, { method: "PUT" });
  assert(response.ok, `Failed to create target for ${url}: ${response.status} ${response.statusText}`);
  const target = await response.json();
  return connect(target.webSocketDebuggerUrl);
}

// Chrome also runs built-in component extensions whose workers end in /background.js,
// so match on the manifest name rather than the URL alone.
async function waitForExtensionWorker() {
  const started = Date.now();

  while (Date.now() - started < START_TIMEOUT_MS) {
    const targets = await waitForJson(`http://127.0.0.1:${REMOTE_DEBUGGING_PORT}/json/list`);
    const candidates = targets.filter((target) =>
      target.type === "service_worker" &&
      target.url.startsWith("chrome-extension://") &&
      target.url.endsWith("/background.js")
    );

    for (const candidate of candidates) {
      const worker = await connect(candidate.webSocketDebuggerUrl);
      try {
        const name = await worker.evaluate("chrome.runtime.getManifest().name");
        if (name === EXTENSION_NAME) {
          return candidate;
        }
      } catch {} finally {
        worker.close();
      }
    }

    await sleep(250);
  }

  throw new Error(`The "${EXTENSION_NAME}" service worker did not load. Use Chromium or Chrome for Testing, or set RSL_BROWSER_PATH.`);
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
              throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Runtime.evaluate failed");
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
        },
        // Closing the socket leaves the tab running, and a stray Reddit tab re-locks every feed.
        async closeTab() {
          await this.send("Page.close").catch(() => {});
          ws.close();
        }
      });
    });

    ws.addEventListener("error", reject);
  });
}

async function waitForJson(url, timeoutMs = 10000) {
  const started = Date.now();

  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return await response.json();
      }
    } catch {}

    await sleep(250);
  }

  throw new Error(`Timed out waiting for ${url}`);
}

function extractExtensionId(url) {
  const match = url.match(/^chrome-extension:\/\/([^/]+)\//);
  assert(match, `Could not extract extension ID from ${url}`);
  return match[1];
}

function randomPort() {
  return 9300 + Math.floor(Math.random() * 600);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}
