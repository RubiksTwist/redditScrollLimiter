const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const REMOTE_DEBUGGING_PORT = Number(process.env.RSL_DEBUG_PORT || randomPort());
const CHROMIUM_START_TIMEOUT_MS = 15000;
const DEFAULT_POST_LIMIT = 100;

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
});

async function main() {
  testRouteRuleMatching();
  const sessionChecks = testSessionLifecycle();

  const browserPath = resolveBrowserPath();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-runtime-smoke-"));
  const browser = launchBrowser(browserPath, profileDir);

  try {
    await waitForJson(`http://127.0.0.1:${REMOTE_DEBUGGING_PORT}/json/version`, CHROMIUM_START_TIMEOUT_MS);
    const workerTarget = await waitForExtensionWorker();
    const extensionId = extractExtensionId(workerTarget.url);

    await setExtensionStorage(extensionId, DEFAULT_POST_LIMIT);
    await runContentScriptSmoke(extensionId);
    await runPopupSmoke(extensionId);

    console.log(JSON.stringify({
      ok: true,
      browserPath,
      extensionId,
      checks: [
        "extension service worker loaded",
        "content script initialized on www.reddit.com",
        "feed include/exclude route rules matched popular, home, specific subreddits, and active lockouts",
        "home sorts, subreddit sorts, multireddits, and custom feeds map to counted routes",
        ...sessionChecks,
        "settings and local route state round-tripped",
        "popup loaded without inline-script CSP failure"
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

function testRouteRuleMatching() {
  const contentScriptPath = path.join(EXTENSION_ROOT, "content-scripts", "reddit-limiter.js");
  const source = fs.readFileSync(contentScriptPath, "utf8");
  const bootstrapPattern = /\s+getSettingsAndState\(\(settings, state\) => \{\s+const limiter = new RedditScrollLimiter\(settings, state\);\s+limiter\.init\(\);\s+\}\);/;
  const testSource = source.replace(
    bootstrapPattern,
    "\n  window.__RSL_TEST_EXPORTS__ = { RedditScrollLimiter, getRouteInfo, getRouteRuleNames, normalizeSettings };"
  );

  assert(testSource !== source, "Could not prepare content-script route-rule test hooks.");

  const context = {
    window: {
      location: {
        href: "https://www.reddit.com/",
        pathname: "/"
      },
      scrollY: 0,
      addEventListener() {}
    },
    document: {
      addEventListener() {},
      documentElement: { classList: { add() {}, remove() {} } },
      body: { classList: { add() {}, remove() {} } }
    },
    console,
    Date,
    URL,
    IntersectionObserver: function IntersectionObserver() {},
    MutationObserver: function MutationObserver() {}
  };

  require("node:vm").runInNewContext(testSource, context, {
    filename: contentScriptPath
  });

  const { RedditScrollLimiter, getRouteInfo, getRouteRuleNames } = context.window.__RSL_TEST_EXPORTS__;
  assert(typeof RedditScrollLimiter === "function", "Route-rule test hooks did not load limiter class.");

  const routeNames = (pathname) => getRouteRuleNames(getRouteInfo(pathname));
  assert(JSON.stringify(routeNames("/popular")) === JSON.stringify(["popular"]), "Popular route should only match popular.");
  assert(routeNames("/").includes("home") && !routeNames("/").includes("popular"), "Home route should not be treated as popular.");
  assert(JSON.stringify(routeNames("/r/technology")) === JSON.stringify(["technology"]), "Subreddit route should match only its subreddit name.");

  const isLimited = (pathname, settings) => {
    context.window.location.pathname = pathname;
    context.window.location.href = `https://www.reddit.com${pathname}`;
    const limiter = new RedditScrollLimiter(settings, {});
    limiter.currentRoute = getRouteInfo(pathname);
    return limiter.isCurrentRouteLimited();
  };

  assert(isLimited("/popular", {
    subredditMode: "only_listed",
    subredditAllowlist: ["popular"]
  }) === true, "Only-listed popular should limit /popular.");
  assert(isLimited("/", {
    subredditMode: "only_listed",
    subredditAllowlist: ["popular"]
  }) === false, "Only-listed popular should not limit home.");
  assert(isLimited("/r/mycommunity", {
    subredditMode: "only_listed",
    subredditAllowlist: ["popular"]
  }) === false, "Only-listed popular should not limit an unrelated subreddit.");
  assert(isLimited("/r/technology", {
    subredditMode: "only_listed",
    subredditAllowlist: ["technology"]
  }) === true, "Only-listed technology should limit r/technology.");
  assert(isLimited("/r/technology", {
    subredditMode: "exclude_listed",
    subredditBlocklist: ["technology"]
  }) === false, "Excluded technology should not limit r/technology.");
  assert(isLimited("/popular", {
    subredditMode: "exclude_listed",
    subredditBlocklist: ["technology"]
  }) === true, "Excluded technology should still limit /popular.");
  assert(isLimited("/r/pics+aww", {
    subredditMode: "only_listed",
    subredditAllowlist: ["pics"]
  }) === true, "Only-listed pics should limit the r/pics+aww multireddit.");
  assert(isLimited("/r/pics+aww", {
    subredditMode: "exclude_listed",
    subredditBlocklist: ["pics"]
  }) === true, "Excluding only pics should still limit r/pics+aww, which also shows aww.");
  assert(isLimited("/r/pics+aww", {
    subredditMode: "exclude_listed",
    subredditBlocklist: ["pics", "aww"]
  }) === false, "Excluding every subreddit in r/pics+aww should leave it unlimited.");

  const linkLimiter = new RedditScrollLimiter({}, {});
  linkLimiter.currentRoute = getRouteInfo("/popular");
  linkLimiter.enabled = true;
  linkLimiter.startRoutePolling = () => {};
  linkLimiter.reconcileGlobalLockout = () => {};
  linkLimiter.cancelSnoozeIfDisabled = () => {};
  linkLimiter.restartActiveTimeTracking = () => {};
  linkLimiter.enforceStateIfNeeded = () => {};
  linkLimiter.handleStorageChange({
    breakLinkUrl: { newValue: "https://example.org/list" },
    breakLinkLabel: { newValue: "my list" }
  }, "sync");
  assert(linkLimiter.settings.breakLinkUrl === "https://example.org/list" && linkLimiter.settings.breakLinkLabel === "my list",
    "A break link saved in the popup should reach an open tab without a reload.");

  const enforceLockout = (pathname, settings) => {
    const limiter = new RedditScrollLimiter(settings, {
      globalLockedUntil: Date.now() + 30 * 60000
    });
    limiter.currentRoute = getRouteInfo(pathname);
    limiter.enabled = true;
    limiter.blocked = true;

    let cleared = false;
    let blocked = false;
    limiter.clearBlockingUi = () => {
      cleared = true;
      limiter.blocked = false;
    };
    limiter.showBlocker = () => {
      blocked = true;
    };
    limiter.reconcileGlobalLockout = () => {};

    limiter.enforceStateIfNeeded();
    return { cleared, blocked };
  };

  const excludedLockout = enforceLockout("/r/technology", {
    subredditMode: "exclude_listed",
    subredditBlocklist: ["technology"]
  });
  assert(excludedLockout.cleared === true, "Excluded subreddit should clear blocker UI during an active lockout.");
  assert(excludedLockout.blocked === false, "Excluded subreddit should not show blocker during an active lockout.");

  const limitedLockout = enforceLockout("/r/technology", {
    subredditMode: "only_listed",
    subredditAllowlist: ["technology"]
  });
  assert(limitedLockout.cleared === false, "Listed-only subreddit should keep lockout enforcement.");
  assert(limitedLockout.blocked === true, "Listed-only subreddit should show blocker during an active lockout.");

  const excludedStart = new RedditScrollLimiter({
    subredditMode: "exclude_listed",
    subredditBlocklist: ["technology"]
  }, {
    globalLockedUntil: Date.now() + 30 * 60000
  });
  excludedStart.currentRoute = getRouteInfo("/r/technology");
  excludedStart.start();
  assert(excludedStart.enabled === false, "Excluded subreddit should not start limiter solely because a global lockout is active.");

  const routeKey = (pathname) => {
    const route = getRouteInfo(pathname);
    return route.countable ? route.key : "not counted";
  };
  for (const [pathname, key] of [
    ["/new/", "home"],
    ["/hot", "home"],
    ["/top/", "home"],
    ["/rising/", "home"],
    ["/controversial/", "home"],
    ["/r/pics/best/", "subreddit:pics"],
    ["/r/pics+aww/", "subreddit:pics+aww"],
    ["/r/pics+aww/new/", "subreddit:pics+aww"],
    ["/user/someone/m/myfeed/", "multi:someone/myfeed"],
    ["/user/someone/m/myfeed/top/", "multi:someone/myfeed"],
    ["/me/m/myfeed/", "multi:me/myfeed"],
    ["/r/pics/comments/abc123/title/", "not counted"]
  ]) {
    assert(routeKey(pathname) === key, `Expected ${pathname} to count as ${key}, got ${routeKey(pathname)}.`);
  }
}

// Loads the real content script and popup into node VMs that share one fake chrome.storage,
// a fake clock, and a small fake DOM, then drives whole break/reset/multi-tab scenarios.
function testSessionLifecycle() {
  const vm = require("node:vm");
  const contentSource = fs.readFileSync(path.join(EXTENSION_ROOT, "content-scripts", "reddit-limiter.js"), "utf8");
  const popupSource = fs.readFileSync(path.join(EXTENSION_ROOT, "popup", "popup.js"), "utf8");
  const STATE_KEY = "redditScrollLimiterState";
  const BLOCKING_UI_IDS = ["reddit-scroll-limiter-overlay", "reddit-scroll-limiter-feed-card"];
  const MINUTE = 60000;
  const failures = [];
  const passed = [];

  const withFallback = (object) => new Proxy(object, {
    get: (target, key, receiver) => (key in target || typeof key === "symbol" ? Reflect.get(target, key, receiver) : () => null)
  });

  class FakeElement {
    constructor(tagName) {
      const classes = new Set();
      this.tagName = String(tagName).toUpperCase();
      this.id = "";
      this.className = "";
      this.textContent = "";
      this.hidden = false;
      this.value = "";
      this.checked = false;
      this.children = [];
      this.attributes = [];
      this.parentElement = null;
      this.dataset = {};
      this.attrs = {};
      this.style = { setProperty() {}, removeProperty() {}, getPropertyValue: () => "" };
      this.classList = {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle: (name, force = !classes.has(name)) => {
          if (force) classes.add(name); else classes.delete(name);
          return force;
        }
      };
      return withFallback(this);
    }

    get parentNode() { return this.parentElement; }
    get isConnected() {
      let node = this;
      while (node.parentElement) node = node.parentElement;
      return node.tagName === "HTML";
    }
    get nextSibling() {
      const siblings = this.parentElement ? this.parentElement.children : [];
      return siblings[siblings.indexOf(this) + 1] || null;
    }
    append(...nodes) { nodes.filter((node) => node && typeof node === "object").forEach((node) => this.appendChild(node)); }
    appendChild(node) { return this.insertBefore(node, null); }
    prepend(...nodes) { nodes.reverse().forEach((node) => this.insertBefore(node, this.children[0] || null)); }
    insertBefore(node, reference) {
      node.remove();
      const index = this.children.indexOf(reference);
      node.parentElement = this;
      if (index < 0) this.children.push(node); else this.children.splice(index, 0, node);
      return node;
    }
    before(...nodes) { nodes.forEach((node) => this.parentElement?.insertBefore(node, this)); }
    after(...nodes) { nodes.reverse().forEach((node) => this.parentElement?.insertBefore(node, this.nextSibling)); }
    remove() {
      if (this.parentElement) {
        this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
        this.parentElement = null;
      }
    }
    replaceWith(node) { this.parentElement?.insertBefore(node, this); this.remove(); }
    replaceChildren(...nodes) { [...this.children].forEach((child) => child.remove()); this.append(...nodes); }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; }
    hasAttribute(name) { return name in this.attrs; }
    removeAttribute(name) { delete this.attrs[name]; }
    contains(node) {
      for (let current = node; current; current = current.parentElement) {
        if (current === this) return true;
      }
      return false;
    }
    attachShadow() {
      this.shadowRoot = new FakeElement("#shadow-root");
      return this.shadowRoot;
    }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    closest() { return null; }
    matches() { return false; }
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }; }
    addEventListener() {}
    removeEventListener() {}
    focus() {}
  }

  const findById = (root, id) => {
    if (root.id === id) return root;
    for (const child of root.children) {
      const found = findById(child, id);
      if (found) return found;
    }
    return null;
  };

  function createWorld(settings = {}, localState) {
    const world = { clock: Date.UTC(2026, 0, 1, 12), localWrites: 0 };
    let timers = [];
    let nextTimerId = 1;
    const store = {
      sync: { postLimit: 3, lockoutMinutes: 30, resetAfterMinutes: 30, limitMode: "posts", ...settings },
      local: localState ? { [STATE_KEY]: localState } : {}
    };
    const listeners = [];
    const system = { frozen: false, closed: false };
    const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
    const FakeDate = class extends Date {
      constructor(...args) { super(...(args.length ? args : [world.clock])); }
      static now() { return world.clock; }
    };
    const schedule = (owner, fn, ms, every) => {
      const id = nextTimerId++;
      timers.push({ id, owner, fn, every, at: world.clock + Math.max(0, Number(ms) || 0) });
      return id;
    };
    const timerApi = (owner) => ({
      setTimeout: (fn, ms) => schedule(owner, fn, ms, 0),
      setInterval: (fn, ms) => schedule(owner, fn, ms, Math.max(1, Number(ms) || 0)),
      clearTimeout: (id) => { timers = timers.filter((timer) => timer.id !== id); },
      clearInterval: (id) => { timers = timers.filter((timer) => timer.id !== id); },
      requestAnimationFrame: (fn) => schedule(owner, fn, 16, 0)
    });
    const systemTimers = timerApi(system);

    world.advance = (ms) => {
      const end = world.clock + ms;
      for (;;) {
        const due = timers
          .filter((timer) => !timer.owner.frozen && !timer.owner.closed && timer.at <= end)
          .sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        world.clock = Math.max(world.clock, due.at);
        if (due.every) due.at = world.clock + due.every; else timers = timers.filter((timer) => timer !== due);
        due.fn();
      }
      world.clock = end;
    };
    world.state = () => copy(store.local[STATE_KEY]) || {};

    const area = (name) => ({
      get(keys, callback) {
        const items = {};
        for (const key of [].concat(keys)) {
          if (key in store[name]) items[key] = copy(store[name][key]);
        }
        systemTimers.setTimeout(() => callback(items), 0);
      },
      set(items, callback) {
        if (name === "local") world.localWrites += 1;
        const changes = {};
        for (const [key, value] of Object.entries(items)) {
          changes[key] = { oldValue: copy(store[name][key]), newValue: copy(value) };
          store[name][key] = copy(value);
        }
        systemTimers.setTimeout(() => {
          for (const listener of listeners) {
            if (!listener.owner.closed) listener.fn(copy(changes), name);
          }
          if (callback) callback();
        }, 0);
      }
    });
    const chromeFor = (owner) => ({
      storage: {
        sync: area("sync"),
        local: area("local"),
        onChanged: { addListener: (fn) => listeners.push({ owner, fn }) }
      },
      runtime: { lastError: undefined, getManifest: () => ({ name: "Reddit Scroll Limiter" }) },
      tabs: { query: (_query, callback) => callback([]), reload() {} }
    });

    world.openTab = (url) => {
      const owner = { frozen: false, closed: false };
      const parsed = new URL(url);
      const documentElement = new FakeElement("html");
      const body = new FakeElement("body");
      documentElement.append(new FakeElement("head"), body);
      const document = withFallback({
        documentElement,
        body,
        visibilityState: "visible",
        hidden: false,
        readyState: "complete",
        createElement: (tag) => new FakeElement(tag),
        getElementById: (id) => findById(documentElement, id),
        querySelector: (selector) => (selector.startsWith("#") ? findById(documentElement, selector.slice(1)) : null),
        querySelectorAll: () => [],
        contains: (node) => documentElement.contains(node),
        addEventListener() {},
        removeEventListener() {}
      });
      const location = {};
      const setLocation = (next) => {
        const target = new URL(next, location.href);
        Object.assign(location, { href: target.href, pathname: target.pathname, hostname: target.hostname, host: target.host, search: target.search });
      };
      setLocation(parsed.href);
      let viewCallback = null;
      const context = {
        console,
        URL,
        Date: FakeDate,
        chrome: chromeFor(owner),
        document,
        location,
        Node: { ELEMENT_NODE: 1 },
        IntersectionObserver: class { constructor(callback) { viewCallback = callback; } observe() {} unobserve() {} disconnect() {} },
        MutationObserver: class { observe() {} disconnect() {} },
        ResizeObserver: class { observe() {} disconnect() {} },
        innerWidth: 1200,
        innerHeight: 900,
        scrollY: 0,
        scrollTo() {},
        addEventListener() {},
        removeEventListener() {},
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        getComputedStyle: () => ({ getPropertyValue: () => "" }),
        ...timerApi(owner)
      };
      context.window = context;
      vm.createContext(context);
      vm.runInContext(contentSource, context);
      world.advance(0);

      return {
        navigate: (next) => setLocation(next),
        see(ids) {
          assert(viewCallback, "The limiter never started watching posts on this page.");
          viewCallback(ids.map((id) => {
            const post = new FakeElement("shreddit-post");
            post.href = `https://www.reddit.com/r/x/comments/${id}/title/`;
            body.append(post);
            return { isIntersecting: true, intersectionRatio: 1, target: post };
          }));
        },
        blocked: () => BLOCKING_UI_IDS.some((id) => findById(documentElement, id)),
        freeze: () => { owner.frozen = true; },
        thaw: () => { owner.frozen = false; }
      };
    };

    world.openPopup = () => {
      const owner = { frozen: false, closed: false };
      const elements = new Map();
      const element = (key) => {
        if (!elements.has(key)) elements.set(key, new FakeElement("div"));
        return elements.get(key);
      };
      const readyListeners = [];
      const document = withFallback({
        body: element("body"),
        documentElement: element("html"),
        getElementById: element,
        querySelector: element,
        querySelectorAll: () => [],
        createElement: (tag) => new FakeElement(tag),
        addEventListener: (type, fn) => { if (type === "DOMContentLoaded") readyListeners.push(fn); }
      });
      const context = { console, URL, Date: FakeDate, chrome: chromeFor(owner), document, ...timerApi(owner) };
      context.window = context;
      vm.createContext(context);
      vm.runInContext(`${popupSource}\n;globalThis.__popup = { resetCurrentSession, cleanupExpiredState };`, context);
      readyListeners.forEach((fn) => fn({ type: "DOMContentLoaded" }));
      world.advance(0);
      return { ...context.__popup, close: () => { owner.closed = true; } };
    };

    return world;
  }

  const scenario = (name, run) => {
    try {
      run();
      passed.push(name);
    } catch (error) {
      failures.push(`${name}: ${error.message}`);
    }
  };
  const minutesLeft = (world) => {
    const lockedUntil = world.state().globalLockedUntil;
    return lockedUntil ? `${Math.round((lockedUntil - world.clock) / MINUTE)} min` : "none";
  };
  const expectFreshCount = (world, tab, label) => {
    tab.see(["fresh1", "fresh2"]);
    world.advance(1000);
    assert(!tab.blocked() && !world.state().globalLockedUntil, `${label}: 2 new posts with limit 3 started a break (${minutesLeft(world)} left), so the old count survived.`);
  };

  scenario("Reset session in the popup ends the break and restarts the count", () => {
    const world = createWorld();
    const tab = world.openTab("https://www.reddit.com/");
    tab.see(["a", "b", "c"]);
    world.advance(1000);
    assert(tab.blocked(), "Seeing 3 posts with limit 3 did not start a break.");
    world.advance(10 * MINUTE);
    const popup = world.openPopup();
    popup.resetCurrentSession();
    world.advance(1000);
    assert(!tab.blocked(), `The break UI stayed up after Reset session (break ${minutesLeft(world)} left).`);
    assert(!world.state().globalLockedUntil, `Reset session left a break of ${minutesLeft(world)}.`);
    expectFreshCount(world, tab, "After Reset session");
  });

  scenario("A break that the popup sees expire first still restarts the count", () => {
    const world = createWorld();
    const tab = world.openTab("https://www.reddit.com/");
    tab.see(["a", "b", "c"]);
    world.advance(1000);
    tab.freeze();
    world.advance(31 * MINUTE);
    const popup = world.openPopup();
    world.advance(1000);
    popup.close();
    tab.thaw();
    world.advance(1000);
    assert(!tab.blocked() && !world.state().globalLockedUntil, `The tab started a new break of ${minutesLeft(world)} when it woke after the break ended.`);
    expectFreshCount(world, tab, "After the break ended");
  });

  scenario("A break that ends on another feed restarts the count of the feed that hit the limit", () => {
    const world = createWorld();
    const tab = world.openTab("https://www.reddit.com/r/x/");
    tab.see(["a", "b", "c"]);
    world.advance(1000);
    world.advance(5 * MINUTE);
    tab.navigate("https://www.reddit.com/");
    world.advance(1000);
    world.advance(25 * MINUTE + 30000);
    assert(!tab.blocked(), "The break UI stayed up after the break ended.");
    tab.navigate("https://www.reddit.com/r/x/");
    world.advance(1000);
    assert(!tab.blocked() && !world.state().globalLockedUntil, `Returning to r/x started a new break of ${minutesLeft(world)}.`);
    expectFreshCount(world, tab, "Back on r/x");
  });

  for (const url of [
    "https://www.reddit.com/new/",
    "https://www.reddit.com/top/?t=day",
    "https://www.reddit.com/r/pics/best/",
    "https://www.reddit.com/r/pics+aww/",
    "https://www.reddit.com/user/someone/m/myfeed/",
    "https://old.reddit.com/rising/",
    "https://old.reddit.com/r/pics+aww/new/",
    "https://old.reddit.com/user/someone/m/myfeed/"
  ]) {
    scenario(`Posts on ${url} count toward the limit`, () => {
      const world = createWorld();
      const tab = world.openTab(url);
      tab.see(["a", "b", "c"]);
      world.advance(1000);
      assert(tab.blocked(), "Seeing 3 posts with limit 3 did not start a break.");
    });
  }

  scenario("Posts mode does not write storage while the reader is idle", () => {
    const world = createWorld({ limitMode: "posts" });
    world.openTab("https://www.reddit.com/");
    world.advance(5000);
    const before = world.localWrites;
    world.advance(MINUTE);
    const writesPerMinute = world.localWrites - before;
    assert(writesPerMinute === 0, `${writesPerMinute} storage.local writes in one idle minute.`);
  });

  scenario("Time mode still starts a break after the time limit", () => {
    const world = createWorld({ limitMode: "time", timeLimitMinutes: 1 });
    const tab = world.openTab("https://www.reddit.com/");
    world.advance(65000);
    assert(tab.blocked(), "One minute of active time with a 1 minute limit did not start a break.");
  });

  scenario("Two tabs on the same feed share one count", () => {
    const world = createWorld();
    const first = world.openTab("https://www.reddit.com/");
    const second = world.openTab("https://www.reddit.com/");
    first.see(["a1", "a2"]);
    world.advance(1000);
    const stored = world.state().routes?.reddit?.seenPostIds || [];
    assert(stored.length === 2, `Storage kept ${stored.length} of the 2 posts the first tab saw.`);
    second.see(["b1"]);
    world.advance(1000);
    assert(world.state().globalLockedUntil, "3 distinct posts across two tabs with limit 3 did not start a break.");
    assert(first.blocked() && second.blocked(), `Break UI first=${first.blocked()} second=${second.blocked()}; both tabs should block.`);
  });

  scenario("Posts on different feeds share one limit", () => {
    const world = createWorld();
    const tab = world.openTab("https://www.reddit.com/");
    tab.see(["a", "b"]);
    world.advance(1000);
    tab.navigate("https://www.reddit.com/r/x/");
    world.advance(1000);
    assert(!tab.blocked(), "2 posts with limit 3 started a break.");
    tab.see(["c"]);
    world.advance(1000);
    assert(tab.blocked(), "2 posts on home and 1 on r/x with limit 3 did not start a break.");
  });

  scenario("A post seen on two feeds counts once", () => {
    const world = createWorld();
    const tab = world.openTab("https://www.reddit.com/");
    tab.see(["a", "b"]);
    world.advance(1000);
    tab.navigate("https://www.reddit.com/r/popular/");
    world.advance(1000);
    tab.see(["a"]);
    world.advance(1000);
    assert(!tab.blocked(), "Seeing post a again on Popular counted it twice.");
    tab.see(["c"]);
    world.advance(1000);
    assert(tab.blocked(), "3 distinct posts across home and Popular with limit 3 did not start a break.");
  });

  scenario("Saving drops route sessions past the reset window", () => {
    const longAgo = Date.UTC(2026, 0, 1, 9);
    const staleSession = { seenPostIds: ["link_old"], viewedPostCount: 1, sessionStartedAt: longAgo, lastActivityAt: longAgo };
    const world = createWorld({}, { routes: { "subreddit:stale": staleSession } });
    const tab = world.openTab("https://www.reddit.com/");
    tab.see(["a"]);
    world.advance(1000);
    const routes = Object.keys(world.state().routes || {});
    assert(!routes.includes("subreddit:stale"), `Stored routes after saving: ${routes.join(", ")}.`);
  });

  assert(failures.length === 0, `Session lifecycle checks failed (${failures.length} of ${failures.length + passed.length}):\n  ${failures.join("\n  ")}`);
  return passed;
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

  throw new Error(
    "No automation-friendly Chromium browser found. Install Chrome for Testing/Chromium, " +
    "or set RSL_BROWSER_PATH to msedge.exe/chrome.exe."
  );
}

function launchBrowser(browserPath, profileDir) {
  const extensionPath = EXTENSION_ROOT.replace(/\\/g, "/");
  const args = [
    `--remote-debugging-port=${REMOTE_DEBUGGING_PORT}`,
    `--user-data-dir=${profileDir}`,
    `--load-extension=${extensionPath}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-popup-blocking",
    "--window-size=1200,900",
    "about:blank"
  ];

  return spawn(browserPath, args, { stdio: "ignore" });
}

async function runContentScriptSmoke(extensionId) {
  const page = await connectToFirstPage();
  const runtimeErrors = [];

  await page.send("Page.enable");
  await page.send("Runtime.enable");
  page.on("Runtime.exceptionThrown", (params) => {
    runtimeErrors.push(params.exceptionDetails?.text || "Runtime exception");
  });

  await page.send("Page.navigate", { url: "https://www.reddit.com/" });
  try {
    await page.waitFor("Page.loadEventFired", 20000);
  } catch {
    await sleep(5000);
  }

  await sleep(3000);
  await page.evaluate(`window.scrollTo(0, Math.min(600, document.documentElement.scrollHeight || 0))`);
  await sleep(1000);

  const pageResult = await page.evaluate(`(() => ({
    href: window.location.href,
    overlayPresent: Boolean(document.getElementById("reddit-scroll-limiter-overlay")),
    bodyBlocked: document.body.classList.contains("reddit-scroll-limiter-blocked")
  }))()`);

  page.close();

  const state = await getExtensionLocalState(extensionId);

  assert(pageResult.href.startsWith("https://www.reddit.com/"), `Expected Reddit page URL, got ${pageResult.href}.`);
  assert(pageResult.overlayPresent === false, "Runtime smoke should not force blocker UI without real Reddit posts.");
  assert(pageResult.bodyBlocked === false, "Runtime smoke should not block the page without a real limit trigger.");
  assert(state.lastKnownRoute?.key === "home", `Expected content script to persist home route, got ${state.lastKnownRoute?.key || "none"}.`);
  assert(state.lastKnownRoute?.href?.startsWith("https://www.reddit.com/"), "Expected persisted route href to be www.reddit.com.");
  assert(runtimeErrors.length === 0, `Runtime errors on Reddit page: ${runtimeErrors.join("; ")}`);
}

async function runPopupSmoke(extensionId) {
  const page = await newPage(`chrome-extension://${extensionId}/popup/popup.html`);
  const runtimeErrors = [];

  await page.send("Page.enable");
  await page.send("Runtime.enable");
  page.on("Runtime.exceptionThrown", (params) => {
    runtimeErrors.push(params.exceptionDetails?.text || "Runtime exception");
  });

  try {
    await page.waitFor("Page.loadEventFired", 10000);
  } catch {
    await sleep(1000);
  }

  await sleep(500);
  const result = await page.evaluate(`(() => ({
    title: document.querySelector("h1")?.textContent || "",
    width: Math.round(document.body.getBoundingClientRect().width),
    limit: document.getElementById("postLimit")?.value,
    slider: document.getElementById("postLimitSlider")?.value,
    enabled: document.getElementById("enabled")?.checked,
    lockoutMinutes: document.getElementById("lockoutMinutes")?.value,
    resetAfterMinutes: document.getElementById("resetAfterMinutes")?.value,
    limitMode: document.getElementById("limitMode")?.value,
    timeLimitMinutes: document.getElementById("timeLimitMinutes")?.value,
    pauseTimerWhenTabHidden: document.getElementById("pauseTimerWhenTabHidden")?.checked,
    subredditMode: document.getElementById("subredditMode")?.value,
    warningEnabled: document.getElementById("warningEnabled")?.checked,
    warningThresholdPercent: document.getElementById("warningThresholdPercent")?.value,
    snoozeEnabled: document.getElementById("snoozeEnabled")?.checked,
    snoozePostCount: document.getElementById("snoozePostCount")?.value,
    snoozeMinutes: document.getElementById("snoozeMinutes")?.value,
    snoozeLimitPerSession: document.getElementById("snoozeLimitPerSession")?.value,
    inlineScripts: document.querySelectorAll("script:not([src])").length,
    inlineHandlers: Array.from(document.querySelectorAll("*")).some((node) =>
      Array.from(node.attributes).some((attribute) => /^on/i.test(attribute.name))
    )
  }))()`);

  page.close();

  assert(result.title === "Reddit Scroll Limiter", "Popup title did not render.");
  assert(result.width === 320, `Expected popup body width 320px, got ${result.width}px.`);
  assert(result.limit === "100", `Expected default popup limit 100, got ${result.limit}.`);
  assert(result.slider === "100", `Expected default slider value 100, got ${result.slider}.`);
  assert(result.enabled === true, "Expected popup enabled toggle to default to true.");
  assert(result.lockoutMinutes === "30", `Expected default lockout 30, got ${result.lockoutMinutes}.`);
  assert(result.resetAfterMinutes === "30", `Expected default reset window 30, got ${result.resetAfterMinutes}.`);
  assert(result.limitMode === "posts", `Expected default limit mode posts, got ${result.limitMode}.`);
  assert(result.timeLimitMinutes === "30", `Expected default time limit 30, got ${result.timeLimitMinutes}.`);
  assert(result.pauseTimerWhenTabHidden === true, "Expected pause-timer toggle to default true.");
  assert(result.subredditMode === "all", `Expected default subreddit mode all, got ${result.subredditMode}.`);
  assert(result.warningEnabled === true, "Expected warning toggle to default true.");
  assert(result.warningThresholdPercent === "80", `Expected warning threshold 80, got ${result.warningThresholdPercent}.`);
  assert(result.snoozeEnabled === true, "Expected snooze toggle to default to true.");
  assert(result.snoozePostCount === "5", `Expected default snooze post count 5, got ${result.snoozePostCount}.`);
  assert(result.snoozeMinutes === "5", `Expected default snooze minutes 5, got ${result.snoozeMinutes}.`);
  assert(result.snoozeLimitPerSession === "1", `Expected default snooze limit 1, got ${result.snoozeLimitPerSession}.`);
  assert(result.inlineScripts === 0, "Popup contains inline scripts.");
  assert(result.inlineHandlers === false, "Popup contains inline event handlers.");
  assert(runtimeErrors.length === 0, `Runtime errors on popup page: ${runtimeErrors.join("; ")}`);
}

async function setExtensionStorage(extensionId, postLimit) {
  const page = await newPage(`chrome-extension://${extensionId}/popup/popup.html`);
  await page.send("Runtime.enable");

  try {
    await page.waitFor("Page.loadEventFired", 10000);
  } catch {
    await sleep(1000);
  }

  await page.evaluate(`new Promise((resolve) => {
    chrome.storage.sync.set({
      postLimit: ${postLimit},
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
      warningThresholdPercent: 80
    }, resolve);
  })`);
  await page.evaluate(`new Promise((resolve) => {
    chrome.storage.local.clear(resolve);
  })`);
  const stored = await page.evaluate(`new Promise((resolve) => {
    chrome.storage.sync.get([
      "postLimit",
      "enabled",
      "resetAfterMinutes",
      "lockoutMinutes",
      "snoozeEnabled",
      "snoozePostCount",
      "limitMode",
      "timeLimitMinutes",
      "pauseTimerWhenTabHidden",
      "subredditMode",
      "warningEnabled",
      "warningThresholdPercent"
    ], resolve);
  })`);
  page.close();

  assert(stored.postLimit === postLimit, `Storage setup failed: expected ${postLimit}, got ${stored.postLimit}.`);
  assert(stored.enabled === true, "Storage setup failed: expected enabled true.");
  assert(stored.resetAfterMinutes === 30, "Storage setup failed: expected resetAfterMinutes 30.");
  assert(stored.lockoutMinutes === 30, "Storage setup failed: expected lockoutMinutes 30.");
  assert(stored.snoozeEnabled === true, "Storage setup failed: expected snoozeEnabled true.");
  assert(stored.snoozePostCount === 5, "Storage setup failed: expected snoozePostCount 5.");
  assert(stored.limitMode === "posts", "Storage setup failed: expected limitMode posts.");
  assert(stored.timeLimitMinutes === 30, "Storage setup failed: expected timeLimitMinutes 30.");
  assert(stored.pauseTimerWhenTabHidden === true, "Storage setup failed: expected pauseTimerWhenTabHidden true.");
  assert(stored.subredditMode === "all", "Storage setup failed: expected subredditMode all.");
  assert(stored.warningEnabled === true, "Storage setup failed: expected warningEnabled true.");
  assert(stored.warningThresholdPercent === 80, "Storage setup failed: expected warningThresholdPercent 80.");
}

async function getExtensionLocalState(extensionId) {
  const page = await newPage(`chrome-extension://${extensionId}/popup/popup.html`);
  await page.send("Runtime.enable");

  try {
    await page.waitFor("Page.loadEventFired", 10000);
  } catch {
    await sleep(1000);
  }

  const state = await page.evaluate(`new Promise((resolve) => {
    chrome.storage.local.get(["redditScrollLimiterState"], (items) => {
      resolve(items.redditScrollLimiterState || {});
    });
  })`);
  page.close();
  return state;
}

async function connectToFirstPage() {
  const targets = await waitForJson(`http://127.0.0.1:${REMOTE_DEBUGGING_PORT}/json/list`);
  const target = targets.find((candidate) => candidate.type === "page");
  assert(target, "No page target found.");
  return connect(target.webSocketDebuggerUrl);
}

async function newPage(url) {
  const target = await createTarget(url);
  assert(target, `No page target found for ${url}.`);
  return connect(target.webSocketDebuggerUrl);
}

async function createTarget(url) {
  const endpoint = `http://127.0.0.1:${REMOTE_DEBUGGING_PORT}/json/new?${encodeURIComponent(url)}`;
  const response = await fetch(endpoint, { method: "PUT" });

  if (!response.ok) {
    throw new Error(`Failed to create target for ${url}: ${response.status} ${response.statusText}`);
  }

  return response.json();
}

async function waitForExtensionWorker() {
  const started = Date.now();
  let workerUrls = [];

  while (Date.now() - started < CHROMIUM_START_TIMEOUT_MS) {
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
