(() => {
  const DEFAULT_SETTINGS = {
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
  const LOCAL_STATE_KEY = "redditScrollLimiterState";
  const MIN_LIMIT = 1;
  const MAX_LIMIT = 500;
  const POST_SELECTOR = [
    "shreddit-post",
    "article[aria-label]",
    "[data-testid=\"post-container\"]",
    ".thing.link"
  ].join(",");
  const OVERLAY_ID = "reddit-scroll-limiter-overlay";
  const WARNING_ID = "reddit-scroll-limiter-warning";
  const ROUTE_POLL_MS = 500;
  const MUTATION_DEBOUNCE_MS = 150;
  const STATE_SAVE_DEBOUNCE_MS = 250;
  const COUNTDOWN_REFRESH_MS = 1000;
  const ACTIVE_TIME_TICK_MS = 1000;
  const WARNING_DISMISS_MS = 5500;
  const VIEW_THRESHOLD = 0.5;
  const RETURN_ZONE_PX = 120;
  const DOWN_KEYS = new Set([" ", "Spacebar", "PageDown", "ArrowDown", "End"]);
  const OVERLAY_CSS = `
    :host {
      all: initial !important;
      position: fixed !important;
      inset: 0 !important;
      z-index: 2147483647 !important;
      display: block !important;
      --surface: #ffffff;
      --text: #0f1a1c;
      --muted: #576f76;
      --border: #e5ebee;
      --scrim: rgba(15, 26, 28, 0.6);
      --secondary: #eaedef;
      --secondary-hover: #dbe0e3;
      --secondary-press: #ccd3d7;
      --accent: #ff4500;
      --accent-hover: #e03d00;
      --accent-press: #c43500;
    }
    :host([data-theme="dark"]) {
      --surface: #181c1f;
      --text: #eef1f3;
      --muted: #a4b2b8;
      --border: #2a3236;
      --scrim: rgba(0, 0, 0, 0.72);
      --secondary: #2a3236;
      --secondary-hover: #343f44;
      --secondary-press: #3e4a50;
    }
    * { box-sizing: border-box; }
    .backdrop {
      position: fixed;
      inset: 0;
      display: grid;
      place-items: center;
      padding: 24px;
      background: var(--scrim);
      color: var(--text);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 16px;
      line-height: 1.4;
    }
    .dialog {
      width: min(400px, 100%);
      padding: 28px 24px 24px;
      border: 1px solid var(--border);
      border-radius: 16px;
      background: var(--surface);
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.35);
      text-align: center;
    }
    h2 {
      margin: 0 0 8px;
      font-size: 22px;
      font-weight: 700;
      line-height: 1.25;
    }
    p { margin: 0; }
    .message {
      color: var(--muted);
      font-size: 15px;
      line-height: 1.45;
    }
    .countdown {
      margin: 20px 0 24px;
      color: var(--muted);
      font-size: 14px;
    }
    .countdown[hidden] { display: none; }
    .clock {
      display: block;
      margin-top: 2px;
      color: var(--text);
      font-size: 40px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      line-height: 1.15;
    }
    .actions {
      display: grid;
      gap: 8px;
    }
    button {
      appearance: none;
      min-height: 44px;
      margin: 0;
      padding: 10px 16px;
      border: 0;
      border-radius: 999px;
      background: var(--secondary);
      color: var(--text);
      font: inherit;
      font-size: 15px;
      font-weight: 600;
      line-height: 1.3;
      cursor: pointer;
      transition: background-color 120ms cubic-bezier(0.2, 0.8, 0.2, 1), transform 120ms cubic-bezier(0.2, 0.8, 0.2, 1);
    }
    button.primary {
      background: var(--accent);
      color: #ffffff;
    }
    @media (hover: hover) and (pointer: fine) {
      button:hover {
        background: var(--secondary-hover);
        transform: translateY(-1px);
        transition-duration: 150ms;
      }
      button.primary:hover { background: var(--accent-hover); }
    }
    button:active {
      background: var(--secondary-press);
      transform: translateY(1px) scale(0.985);
      transition-duration: 90ms;
    }
    button.primary:active { background: var(--accent-press); }
    button:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    @media (prefers-reduced-motion: reduce) {
      button,
      button:hover,
      button:active {
        transform: none;
        transition: none;
      }
    }
  `;

  class RedditScrollLimiter {
    constructor(settings, state) {
      this.settings = normalizeSettings(settings);
      this.state = normalizeLocalState(state);
      this.enabled = false;
      this.blocked = false;
      this.lockSuppressedAboveLimit = false;
      this.seenPostIds = new Set();
      this.observedPosts = new WeakSet();
      this.currentRoute = getRouteInfo();
      this.lastUrl = window.location.href;
      this.lastScrollY = window.scrollY;
      this.limitReachedY = 0;
      this.touchStartY = 0;
      this.lastLockReason = "";
      this.mutationObserver = null;
      this.intersectionObserver = null;
      this.mutationTimer = 0;
      this.routeTimer = 0;
      this.stateSaveTimer = 0;
      this.countdownTimer = 0;
      this.activeTimeTimer = 0;
      this.warningTimer = 0;

      this.handleStorageChange = this.handleStorageChange.bind(this);
      this.handlePopstate = this.handlePopstate.bind(this);
      this.handleWheel = this.handleWheel.bind(this);
      this.handleTouchStart = this.handleTouchStart.bind(this);
      this.handleTouchMove = this.handleTouchMove.bind(this);
      this.handleKeydown = this.handleKeydown.bind(this);
      this.handleScroll = this.handleScroll.bind(this);
      this.handleRoutePoll = this.handleRoutePoll.bind(this);
      this.handleMutations = this.handleMutations.bind(this);
      this.handleIntersections = this.handleIntersections.bind(this);
      this.handleVisibilityChange = this.handleVisibilityChange.bind(this);
      this.handleActiveTimeTick = this.handleActiveTimeTick.bind(this);
    }

    init() {
      chrome.storage.onChanged.addListener(this.handleStorageChange);
      window.addEventListener("popstate", this.handlePopstate);
      window.addEventListener("wheel", this.handleWheel, { capture: true, passive: false });
      window.addEventListener("touchstart", this.handleTouchStart, { capture: true, passive: true });
      window.addEventListener("touchmove", this.handleTouchMove, { capture: true, passive: false });
      window.addEventListener("keydown", this.handleKeydown, true);
      window.addEventListener("scroll", this.handleScroll, { passive: true });
      document.addEventListener("visibilitychange", this.handleVisibilityChange);

      this.startRoutePolling();
      this.reconcileGlobalLockout();

      if (this.settings.enabled && this.currentRoute.countable && this.isCurrentRouteLimited()) {
        this.start();
      } else {
        this.persistLastKnownRoute();
      }
    }

    start() {
      if (this.enabled || !this.currentRoute.countable || !this.isCurrentRouteLimited()) {
        return;
      }

      this.enabled = true;
      this.loadRouteSession();
      this.startObservers();
      this.scanForPosts();
      this.startActiveTimeTracking();
      this.enforceStateIfNeeded();
    }

    stop() {
      this.enabled = false;
      this.blocked = false;
      this.lockSuppressedAboveLimit = false;
      this.seenPostIds.clear();
      this.observedPosts = new WeakSet();
      this.stopObservers();
      this.stopRoutePolling();
      this.stopCountdown();
      this.stopActiveTimeTracking();
      this.removeWarning();
      this.removeOverlay();
      document.documentElement.classList.remove("reddit-scroll-limiter-blocked");
      document.body.classList.remove("reddit-scroll-limiter-blocked");
      this.scheduleStateSave();
    }

    pauseCurrentRoute() {
      this.saveCurrentRouteSession();
      this.enabled = false;
      this.blocked = false;
      this.lockSuppressedAboveLimit = false;
      this.seenPostIds.clear();
      this.observedPosts = new WeakSet();
      this.stopObservers();
      this.stopCountdown();
      this.stopActiveTimeTracking();
      this.removeWarning();
      this.removeOverlay();
      document.documentElement.classList.remove("reddit-scroll-limiter-blocked");
      document.body.classList.remove("reddit-scroll-limiter-blocked");
      this.persistLastKnownRoute();
    }

    startObservers() {
      if (!this.intersectionObserver) {
        this.intersectionObserver = new IntersectionObserver(this.handleIntersections, {
          threshold: [VIEW_THRESHOLD]
        });
      }

      if (!this.mutationObserver && document.body) {
        this.mutationObserver = new MutationObserver(this.handleMutations);
        this.mutationObserver.observe(document.body, {
          childList: true,
          subtree: true
        });
      }
    }

    stopObservers() {
      clearTimeout(this.mutationTimer);
      this.mutationTimer = 0;

      if (this.mutationObserver) {
        this.mutationObserver.disconnect();
        this.mutationObserver = null;
      }

      if (this.intersectionObserver) {
        this.intersectionObserver.disconnect();
        this.intersectionObserver = null;
      }
    }

    startRoutePolling() {
      if (!this.routeTimer) {
        this.routeTimer = setInterval(this.handleRoutePoll, ROUTE_POLL_MS);
      }
    }

    stopRoutePolling() {
      if (this.routeTimer) {
        clearInterval(this.routeTimer);
        this.routeTimer = 0;
      }
    }

    startCountdown() {
      if (!this.countdownTimer) {
        this.countdownTimer = setInterval(() => this.refreshCountdown(), COUNTDOWN_REFRESH_MS);
      }
    }

    stopCountdown() {
      if (this.countdownTimer) {
        clearInterval(this.countdownTimer);
        this.countdownTimer = 0;
      }
    }

    startActiveTimeTracking() {
      if (this.activeTimeTimer || !this.shouldTrackActiveTime()) {
        return;
      }

      this.markActiveTickStart();
      this.activeTimeTimer = setInterval(this.handleActiveTimeTick, ACTIVE_TIME_TICK_MS);
    }

    stopActiveTimeTracking() {
      if (this.activeTimeTimer) {
        clearInterval(this.activeTimeTimer);
        this.activeTimeTimer = 0;
      }
      this.clearActiveTickStart();
    }

    restartActiveTimeTracking() {
      this.stopActiveTimeTracking();
      this.startActiveTimeTracking();
    }

    handleStorageChange(changes, areaName) {
      if (areaName === "sync") {
        const nextSettings = {
          ...this.settings,
          postLimit: changes.postLimit ? changes.postLimit.newValue : this.settings.postLimit,
          enabled: changes.enabled ? changes.enabled.newValue : this.settings.enabled,
          resetAfterMinutes: changes.resetAfterMinutes ? changes.resetAfterMinutes.newValue : this.settings.resetAfterMinutes,
          lockoutMinutes: changes.lockoutMinutes ? changes.lockoutMinutes.newValue : this.settings.lockoutMinutes,
          snoozeEnabled: changes.snoozeEnabled ? changes.snoozeEnabled.newValue : this.settings.snoozeEnabled,
          snoozeMinutes: changes.snoozeMinutes ? changes.snoozeMinutes.newValue : this.settings.snoozeMinutes,
          snoozePostCount: changes.snoozePostCount ? changes.snoozePostCount.newValue : this.settings.snoozePostCount,
          snoozeLimitPerSession: changes.snoozeLimitPerSession ? changes.snoozeLimitPerSession.newValue : this.settings.snoozeLimitPerSession,
          showCountdown: changes.showCountdown ? changes.showCountdown.newValue : this.settings.showCountdown,
          limitMode: changes.limitMode ? changes.limitMode.newValue : this.settings.limitMode,
          timeLimitMinutes: changes.timeLimitMinutes ? changes.timeLimitMinutes.newValue : this.settings.timeLimitMinutes,
          pauseTimerWhenTabHidden: changes.pauseTimerWhenTabHidden ? changes.pauseTimerWhenTabHidden.newValue : this.settings.pauseTimerWhenTabHidden,
          subredditMode: changes.subredditMode ? changes.subredditMode.newValue : this.settings.subredditMode,
          subredditAllowlist: changes.subredditAllowlist ? changes.subredditAllowlist.newValue : this.settings.subredditAllowlist,
          subredditBlocklist: changes.subredditBlocklist ? changes.subredditBlocklist.newValue : this.settings.subredditBlocklist,
          warningEnabled: changes.warningEnabled ? changes.warningEnabled.newValue : this.settings.warningEnabled,
          warningThresholdPercent: changes.warningThresholdPercent ? changes.warningThresholdPercent.newValue : this.settings.warningThresholdPercent
        };

        this.settings = normalizeSettings(nextSettings);

        if (!this.settings.enabled) {
          this.stop();
          return;
        }

        this.startRoutePolling();
        this.reconcileGlobalLockout();

        if (!this.enabled && this.currentRoute.countable) {
          this.start();
          return;
        }

        if (this.enabled) {
          this.cancelSnoozeIfDisabled();
          this.restartActiveTimeTracking();
          this.enforceStateIfNeeded();
        }

        return;
      }

      if (areaName === "local" && changes[LOCAL_STATE_KEY]) {
        const previous = this.state;
        this.state = normalizeLocalState(changes[LOCAL_STATE_KEY].newValue);
        this.syncCurrentRouteSession(previous.routes[this.currentRoute.key]);

        if (previous.globalLockedUntil && !this.state.globalLockedUntil) {
          this.clearBlockingUi();
        }

        this.enforceStateIfNeeded();
      }
    }

    // Another tab or the popup wrote the state. A newer stored session replaces this tab's count,
    // the same session merges both counts, and an older or missing one keeps this tab's session.
    syncCurrentRouteSession(mine) {
      if (!this.enabled || !this.currentRoute.countable || !mine) {
        return;
      }

      const key = this.currentRoute.key;
      const stored = this.state.routes[key];
      const storedStartedAt = Number(stored?.sessionStartedAt) || 0;
      const mineStartedAt = Number(mine.sessionStartedAt) || 0;

      if (storedStartedAt < mineStartedAt) {
        this.state.routes[key] = mine;
      } else if (storedStartedAt > mineStartedAt) {
        this.restartRouteCount(normalizeRouteSession(stored).seenPostIds);
      } else {
        const seenPostIds = new Set([...normalizeRouteSession(stored).seenPostIds, ...this.seenPostIds]);
        this.seenPostIds = seenPostIds;
        this.state.routes[key] = { ...stored, seenPostIds: Array.from(seenPostIds), viewedPostCount: seenPostIds.size };
      }
    }

    handleMutations() {
      if (!this.enabled || !this.currentRoute.countable || !this.isCurrentRouteLimited()) {
        return;
      }

      clearTimeout(this.mutationTimer);
      this.mutationTimer = setTimeout(() => {
        this.scanForPosts();
      }, MUTATION_DEBOUNCE_MS);
    }

    scanForPosts() {
      if (!this.enabled || !this.intersectionObserver || !this.currentRoute.countable || !this.isCurrentRouteLimited()) {
        return;
      }

      const posts = document.querySelectorAll(POST_SELECTOR);

      for (const post of posts) {
        if (!this.observedPosts.has(post) && isLikelyFeedPost(post)) {
          this.observedPosts.add(post);
          this.intersectionObserver.observe(post);
        }
      }
    }

    handleIntersections(entries) {
      if (!this.enabled || this.blocked || !this.currentRoute.countable || !this.isCurrentRouteLimited() || this.isSnoozed()) {
        return;
      }

      let changed = false;

      for (const entry of entries) {
        if (!entry.isIntersecting || entry.intersectionRatio < VIEW_THRESHOLD) {
          continue;
        }

        const postId = getStablePostId(entry.target);
        if (postId && !this.seenPostIds.has(postId)) {
          this.seenPostIds.add(postId);
          changed = true;

          if (this.seenPostIds.size >= this.getEffectivePostLimit()) {
            break;
          }
        }
      }

      if (changed) {
        this.saveCurrentRouteSession();
        this.scheduleStateSave();
      }

      this.enforceStateIfNeeded();
    }

    enforceStateIfNeeded() {
      if (!this.settings.enabled || !this.currentRoute.countable) {
        return;
      }

      this.reconcileGlobalLockout();

      if (this.isSnoozed()) {
        this.clearBlockingUi();
        return;
      }

      if (this.isLockSuppressedAboveLimit()) {
        return;
      }

      if (!this.isCurrentRouteLimited()) {
        this.clearBlockingUi();
        return;
      }

      if (this.state.globalLockedUntil > Date.now()) {
        this.showBlocker("lockout");
        return;
      }

      this.maybeShowWarning();

      const lockReason = this.getTriggeredLimitReason();
      if (this.enabled && lockReason) {
        this.state.globalLockedUntil = Date.now() + (this.settings.lockoutMinutes * 60000);
        this.saveCurrentRouteSession();
        this.scheduleStateSave();
        this.showBlocker(lockReason);
      }
    }

    showBlocker(reason) {
      if (!this.blocked) {
        this.limitReachedY = window.scrollY;
      }

      this.removeWarning();

      if (this.blocked && document.getElementById(OVERLAY_ID)) {
        return;
      }

      this.lastLockReason = reason;
      this.blocked = true;
      this.lockSuppressedAboveLimit = false;
      this.stopActiveTimeTracking();
      document.documentElement.classList.add("reddit-scroll-limiter-blocked");
      document.body.classList.add("reddit-scroll-limiter-blocked");
      this.showOverlay(reason);
      this.startCountdown();
    }

    clearBlockingUi(suppressAboveLimit = false) {
      this.blocked = false;
      this.lockSuppressedAboveLimit = suppressAboveLimit && this.state.globalLockedUntil > Date.now();
      this.stopCountdown();
      this.removeOverlay();
      document.documentElement.classList.remove("reddit-scroll-limiter-blocked");
      document.body.classList.remove("reddit-scroll-limiter-blocked");
      this.startActiveTimeTracking();
    }

    handlePopstate() {
      this.handleRouteChangeIfNeeded();
    }

    handleRoutePoll() {
      this.handleRouteChangeIfNeeded();
      this.enforceStateIfNeeded();
    }

    handleRouteChangeIfNeeded() {
      if (window.location.href === this.lastUrl) {
        return;
      }

      this.saveCurrentRouteSession();
      this.lastUrl = window.location.href;
      this.currentRoute = getRouteInfo();
      this.persistLastKnownRoute();

      if (!this.settings.enabled) {
        return;
      }

      if (this.currentRoute.countable && this.isCurrentRouteLimited()) {
        if (!this.enabled) {
          this.start();
        } else {
          this.loadRouteSession();
          this.scanForPosts();
          this.enforceStateIfNeeded();
        }
      } else if (this.enabled) {
        this.pauseCurrentRoute();
      } else {
        this.enforceStateIfNeeded();
      }
    }

    loadRouteSession() {
      this.currentRoute = getRouteInfo();
      this.persistLastKnownRoute();

      if (!this.currentRoute.countable) {
        return;
      }

      const existing = this.getRouteSession();
      const expired = this.isRouteSessionExpired(existing);
      const session = expired ? createRouteSession(Date.now()) : normalizeRouteSession(existing);

      this.state.routes[this.currentRoute.key] = session;
      this.seenPostIds = new Set(session.seenPostIds);
      this.observedPosts = new WeakSet();
      this.blocked = false;
      this.lockSuppressedAboveLimit = false;
      this.limitReachedY = 0;
      this.lastScrollY = window.scrollY;
      this.removeOverlay();
      document.documentElement.classList.remove("reddit-scroll-limiter-blocked");
      document.body.classList.remove("reddit-scroll-limiter-blocked");

      if (this.intersectionObserver) {
        this.intersectionObserver.disconnect();
      }

      this.scheduleStateSave();
      this.restartActiveTimeTracking();
    }

    saveCurrentRouteSession() {
      if (!this.currentRoute.countable) {
        return;
      }

      const now = Date.now();
      const existing = normalizeRouteSession(this.getRouteSession());
      this.state.routes[this.currentRoute.key] = {
        ...existing,
        seenPostIds: Array.from(this.seenPostIds).slice(0, MAX_LIMIT),
        viewedPostCount: this.seenPostIds.size,
        sessionStartedAt: existing.sessionStartedAt || now,
        lastActivityAt: now,
        snoozedUntil: existing.snoozedUntil || null,
        postSnoozeAllowance: existing.postSnoozeAllowance || 0,
        snoozesUsed: existing.snoozesUsed || 0
      };
      this.state.lastKnownRoute = {
        key: this.currentRoute.key,
        label: this.currentRoute.label,
        href: window.location.href,
        updatedAt: now
      };
    }

    getRouteSession() {
      if (!this.currentRoute.countable) {
        return createRouteSession(Date.now());
      }

      return this.state.routes[this.currentRoute.key] || createRouteSession(Date.now());
    }

    isRouteSessionExpired(session) {
      if (!this.settings.resetAfterMinutes) {
        return false;
      }

      const normalized = normalizeRouteSession(session);
      if (!normalized.lastActivityAt) {
        return false;
      }

      return Date.now() - normalized.lastActivityAt > this.settings.resetAfterMinutes * 60000;
    }

    isCurrentRouteLimited() {
      if (!this.currentRoute.countable) {
        return false;
      }

      const routeNames = getRouteRuleNames(this.currentRoute);
      const allowlist = new Set(this.settings.subredditAllowlist);
      const blocklist = new Set(this.settings.subredditBlocklist);

      if (this.settings.subredditMode === "only_listed") {
        return routeNames.some((name) => allowlist.has(name));
      }

      if (this.settings.subredditMode === "exclude_listed") {
        return !routeNames.some((name) => blocklist.has(name));
      }

      return true;
    }

    persistLastKnownRoute() {
      if (!this.currentRoute.countable) {
        return;
      }

      this.state.lastKnownRoute = {
        key: this.currentRoute.key,
        label: this.currentRoute.label,
        href: window.location.href,
        updatedAt: Date.now()
      };
      this.scheduleStateSave();
    }

    scheduleStateSave() {
      clearTimeout(this.stateSaveTimer);
      this.stateSaveTimer = setTimeout(() => {
        this.persistStateNow();
      }, STATE_SAVE_DEBOUNCE_MS);
    }

    persistStateNow() {
      clearTimeout(this.stateSaveTimer);
      this.stateSaveTimer = 0;

      for (const [key, session] of Object.entries(this.state.routes)) {
        if (key !== this.currentRoute.key && this.isRouteSessionExpired(session)) {
          delete this.state.routes[key];
        }
      }

      chrome.storage.local.set({ [LOCAL_STATE_KEY]: this.state });
    }

    reconcileGlobalLockout() {
      if (this.state.globalLockedUntil && this.state.globalLockedUntil <= Date.now()) {
        this.state.globalLockedUntil = null;
        this.resetRouteSessions();
        this.clearBlockingUi();
        this.scheduleStateSave();
      }
    }

    resetRouteSessions() {
      const now = Date.now();
      for (const key of Object.keys(this.state.routes)) {
        this.state.routes[key] = createRouteSession(now);
      }

      if (this.currentRoute.countable) {
        this.state.routes[this.currentRoute.key] = createRouteSession(now);
        this.restartRouteCount([]);
      }
    }

    restartRouteCount(seenPostIds) {
      this.seenPostIds = new Set(seenPostIds);
      this.observedPosts = new WeakSet();
      this.limitReachedY = 0;

      if (this.intersectionObserver) {
        this.intersectionObserver.disconnect();
      }

      this.scanForPosts();
    }

    cancelSnoozeIfDisabled() {
      if (this.settings.snoozeEnabled || !this.currentRoute.countable) {
        return;
      }

      const session = normalizeRouteSession(this.getRouteSession());
      if (session.snoozedUntil || session.postSnoozeAllowance) {
        session.snoozedUntil = null;
        session.postSnoozeAllowance = 0;
        this.state.routes[this.currentRoute.key] = session;
        this.scheduleStateSave();
      }
    }

    isSnoozed() {
      if (!this.settings.snoozeEnabled || !this.currentRoute.countable) {
        return false;
      }

      const session = normalizeRouteSession(this.getRouteSession());
      if (!session.snoozedUntil) {
        return false;
      }

      if (session.snoozedUntil <= Date.now()) {
        session.snoozedUntil = null;
        this.state.routes[this.currentRoute.key] = session;
        this.scheduleStateSave();
        return false;
      }

      return true;
    }

    canSnooze() {
      if (!this.settings.snoozeEnabled || !this.currentRoute.countable) {
        return false;
      }

      const session = normalizeRouteSession(this.getRouteSession());
      return session.snoozesUsed < this.settings.snoozeLimitPerSession;
    }

    snooze() {
      if (!this.canSnooze()) {
        return;
      }

      const session = normalizeRouteSession(this.getRouteSession());
      session.snoozesUsed += 1;
      this.state.globalLockedUntil = null;

      if (this.settings.limitMode === "posts") {
        session.postSnoozeAllowance += this.settings.snoozePostCount;
        session.snoozedUntil = null;
      } else {
        session.snoozedUntil = Date.now() + (this.settings.snoozeMinutes * 60000);
      }

      this.state.routes[this.currentRoute.key] = session;
      this.saveCurrentRouteSession();
      this.scheduleStateSave();
      this.clearBlockingUi();
      this.startActiveTimeTracking();
    }

    shouldTrackActiveTime() {
      return (
        this.settings.limitMode === "time" &&
        this.enabled &&
        this.currentRoute.countable &&
        this.isCurrentRouteLimited() &&
        !this.blocked &&
        !(this.state.globalLockedUntil > Date.now()) &&
        (!this.settings.pauseTimerWhenTabHidden || document.visibilityState === "visible")
      );
    }

    handleActiveTimeTick() {
      if (!this.shouldTrackActiveTime()) {
        this.stopActiveTimeTracking();
        return;
      }

      const now = Date.now();
      const session = normalizeRouteSession(this.getRouteSession());
      const previous = session.lastActiveTickAt || now;
      const deltaSeconds = Math.max(0, Math.min(5, Math.round((now - previous) / 1000)));

      session.activeSeconds += deltaSeconds;
      session.lastActiveTickAt = now;
      session.lastActivityAt = now;
      this.state.routes[this.currentRoute.key] = session;
      this.scheduleStateSave();
      this.enforceStateIfNeeded();
    }

    handleVisibilityChange() {
      if (document.visibilityState === "visible") {
        this.startActiveTimeTracking();
      } else if (this.settings.pauseTimerWhenTabHidden) {
        this.stopActiveTimeTracking();
      }
    }

    markActiveTickStart() {
      if (!this.currentRoute.countable) {
        return;
      }

      const session = normalizeRouteSession(this.getRouteSession());
      session.lastActiveTickAt = Date.now();
      this.state.routes[this.currentRoute.key] = session;
      this.scheduleStateSave();
    }

    clearActiveTickStart() {
      if (!this.currentRoute.countable) {
        return;
      }

      const session = normalizeRouteSession(this.getRouteSession());
      session.lastActiveTickAt = null;
      this.state.routes[this.currentRoute.key] = session;
      this.scheduleStateSave();
    }

    getTriggeredLimitReason() {
      const mode = this.settings.limitMode;
      const session = normalizeRouteSession(this.getRouteSession());
      const postTriggered = this.seenPostIds.size >= this.getEffectivePostLimit(session);
      const timeTriggered = session.activeSeconds >= this.settings.timeLimitMinutes * 60;

      if (mode === "posts" && postTriggered) {
        return "postLimit";
      }

      if (mode === "time" && timeTriggered) {
        return "timeLimit";
      }

      return "";
    }

    maybeShowWarning() {
      if (!this.settings.warningEnabled || this.blocked || !this.currentRoute.countable) {
        return;
      }

      const session = normalizeRouteSession(this.getRouteSession());
      if (session.warningShown) {
        return;
      }

      const warningText = this.getWarningText(session);
      if (!warningText) {
        return;
      }

      session.warningShown = true;
      this.state.routes[this.currentRoute.key] = session;
      this.scheduleStateSave();
      this.showWarning(warningText);
    }

    getWarningText(session) {
      const threshold = this.settings.warningThresholdPercent / 100;
      const mode = this.settings.limitMode;

      if (mode === "posts") {
        const effectivePostLimit = this.getEffectivePostLimit(session);
        if (this.seenPostIds.size >= Math.ceil(effectivePostLimit * threshold)) {
          const count = Math.min(this.seenPostIds.size, effectivePostLimit);
          return `You are close to your Reddit limit: ${count} of ${effectivePostLimit} posts.`;
        }
      }

      if (mode === "time") {
        const timeLimitSeconds = this.settings.timeLimitMinutes * 60;
        if (session.activeSeconds >= Math.ceil(timeLimitSeconds * threshold)) {
          const remainingMinutes = Math.max(1, Math.ceil((timeLimitSeconds - session.activeSeconds) / 60));
          return `${remainingMinutes} ${remainingMinutes === 1 ? "minute" : "minutes"} left before your Reddit break.`;
        }
      }

      return "";
    }

    getEffectivePostLimit(session = this.getRouteSession()) {
      const normalized = normalizeRouteSession(session);
      return this.settings.postLimit + normalized.postSnoozeAllowance;
    }

    showWarning(text) {
      this.removeWarning();

      const warning = document.createElement("div");
      warning.id = WARNING_ID;
      warning.setAttribute("role", "status");
      warning.textContent = text;
      document.documentElement.appendChild(warning);

      clearTimeout(this.warningTimer);
      this.warningTimer = setTimeout(() => {
        this.removeWarning();
      }, WARNING_DISMISS_MS);
    }

    removeWarning() {
      clearTimeout(this.warningTimer);
      this.warningTimer = 0;
      const warning = document.getElementById(WARNING_ID);
      if (warning) {
        warning.remove();
      }
    }

    handleScroll() {
      const currentScrollY = window.scrollY;

      if (this.isLockSuppressedAboveLimit() && currentScrollY > Math.max(0, this.limitReachedY - RETURN_ZONE_PX)) {
        this.lockSuppressedAboveLimit = false;
        this.showBlocker("restored");
        this.lastScrollY = currentScrollY;
        return;
      }

      if (this.blocked && currentScrollY < Math.max(0, this.limitReachedY - RETURN_ZONE_PX)) {
        this.clearBlockingUi(true);
      }

      this.lastScrollY = currentScrollY;
    }

    handleWheel(event) {
      if (!this.shouldBlockMovement(event.deltaY)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      this.restoreSuppressedBlocker();
    }

    handleTouchStart(event) {
      this.touchStartY = event.touches && event.touches.length > 0 ? event.touches[0].clientY : 0;
    }

    handleTouchMove(event) {
      if ((!this.blocked && !this.isLockSuppressedAboveLimit()) || !event.touches || event.touches.length === 0) {
        return;
      }

      const currentY = event.touches[0].clientY;
      const fingerMovedUp = currentY < this.touchStartY;
      if (this.blocked || fingerMovedUp) {
        event.preventDefault();
        event.stopPropagation();
        this.restoreSuppressedBlocker();
      }
    }

    handleKeydown(event) {
      if (!this.blocked && !this.isLockSuppressedAboveLimit()) {
        return;
      }

      if (this.blocked && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      const path = event.composedPath();
      if (isTextEntry(path[0]) || path.includes(document.getElementById(OVERLAY_ID))) {
        return;
      }

      if (DOWN_KEYS.has(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        this.restoreSuppressedBlocker();
      }
    }

    shouldBlockMovement(deltaY) {
      return this.blocked || (this.isLockSuppressedAboveLimit() && deltaY > 0);
    }

    showOverlay(reason) {
      this.removeOverlay();

      // The dialog lives in a shadow root so Reddit's page CSS cannot restyle it.
      const host = document.createElement("div");
      host.id = OVERLAY_ID;
      host.dataset.reason = reason;
      host.dataset.theme = getPageTheme();
      const root = host.attachShadow({ mode: "open" });

      const style = document.createElement("style");
      style.textContent = OVERLAY_CSS;

      const dialog = document.createElement("section");
      dialog.className = "dialog";
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.setAttribute("aria-labelledby", "title");
      dialog.setAttribute("aria-describedby", "message");

      const title = document.createElement("h2");
      title.id = "title";
      title.textContent = "Time for a break";

      const message = document.createElement("p");
      message.id = "message";
      message.className = "message";
      message.textContent = this.getOverlayMessage();

      const countdown = document.createElement("p");
      countdown.className = "countdown";
      countdown.setAttribute("role", "timer");
      countdown.hidden = !this.settings.showCountdown;
      const clock = document.createElement("strong");
      clock.className = "clock";
      countdown.append("Feeds reopen in ", clock);

      const actions = document.createElement("div");
      actions.className = "actions";

      const breakLinkButton = this.settings.breakLinkUrl
        ? createButton(`Go to ${this.getBreakLinkName()}`, () => this.followBreakLink())
        : null;
      const returnButton = createButton("Return to viewed posts", () => this.returnToViewedPosts());
      const primaryButton = breakLinkButton || returnButton;
      primaryButton.classList.add("primary");

      actions.append(...[breakLinkButton, returnButton].filter(Boolean));
      if (this.canSnooze()) {
        actions.append(createButton(this.getSnoozeButtonText(), () => this.snooze()));
      }

      dialog.append(title, message, countdown, actions);
      const backdrop = document.createElement("div");
      backdrop.className = "backdrop";
      backdrop.append(dialog);
      root.append(style, backdrop);
      document.documentElement.appendChild(host);
      this.refreshCountdown();

      requestAnimationFrame(() => {
        primaryButton.focus();
      });
    }

    getBreakLinkName() {
      return this.settings.breakLinkLabel || new URL(this.settings.breakLinkUrl).hostname.replace(/^www\./, "");
    }

    followBreakLink() {
      this.persistStateNow();
      window.location.assign(this.settings.breakLinkUrl);
    }

    returnToViewedPosts() {
      const returnOffset = Math.min(Math.max(window.innerHeight * 1.25, 900), 1600);
      const returnY = Math.max(0, this.limitReachedY - returnOffset);
      this.clearBlockingUi(true);
      this.lastScrollY = returnY;
      requestAnimationFrame(() => {
        window.scrollTo({
          top: returnY,
          behavior: "auto"
        });
      });
    }

    getSnoozeButtonText() {
      if (this.settings.limitMode === "posts") {
        return `Allow ${this.settings.snoozePostCount} more posts`;
      }

      return `Allow ${formatMinutes(this.settings.snoozeMinutes * 60000)} more`;
    }

    getOverlayMessage() {
      const session = normalizeRouteSession(this.getRouteSession());

      if (this.lastLockReason === "timeLimit") {
        return `You've been scrolling for ${formatMinutes(session.activeSeconds * 1000)}.`;
      }

      if (this.seenPostIds.size === 0) {
        return "Your Reddit break has started.";
      }

      const displayedCount = Math.min(this.seenPostIds.size, this.getEffectivePostLimit(session));
      return `You've scrolled through ${displayedCount} posts.`;
    }

    getRemainingLockoutMs() {
      if (!this.state.globalLockedUntil) {
        return this.settings.lockoutMinutes * 60000;
      }

      return Math.max(0, this.state.globalLockedUntil - Date.now());
    }

    refreshCountdown() {
      this.reconcileGlobalLockout();

      const clock = document.getElementById(OVERLAY_ID)?.shadowRoot.querySelector(".clock");
      if (clock) {
        clock.textContent = formatClock(this.getRemainingLockoutMs());
      }
    }

    restoreSuppressedBlocker() {
      if (this.isLockSuppressedAboveLimit()) {
        this.lockSuppressedAboveLimit = false;
        this.showBlocker("restored");
      }
    }

    removeOverlay() {
      const overlay = document.getElementById(OVERLAY_ID);
      if (overlay) {
        overlay.remove();
      }
    }

    isLockSuppressedAboveLimit() {
      return this.lockSuppressedAboveLimit && this.state.globalLockedUntil > Date.now();
    }
  }

  getSettingsAndState((settings, state) => {
    const limiter = new RedditScrollLimiter(settings, state);
    limiter.init();
  });

  function getSettingsAndState(callback) {
    chrome.storage.sync.get(Object.keys(DEFAULT_SETTINGS), (settings) => {
      chrome.storage.local.get([LOCAL_STATE_KEY], (stateItems) => {
        callback(
          { ...DEFAULT_SETTINGS, ...settings },
          stateItems[LOCAL_STATE_KEY]
        );
      });
    });
  }

  function normalizeSettings(settings) {
    return {
      postLimit: clampNumber(settings.postLimit, DEFAULT_SETTINGS.postLimit, MIN_LIMIT, MAX_LIMIT),
      enabled: settings.enabled !== false,
      resetAfterMinutes: clampNumber(settings.resetAfterMinutes, DEFAULT_SETTINGS.resetAfterMinutes, 0, 10080),
      lockoutMinutes: clampNumber(settings.lockoutMinutes, DEFAULT_SETTINGS.lockoutMinutes, 1, 1440),
      snoozeEnabled: settings.snoozeEnabled !== false,
      snoozeMinutes: clampNumber(settings.snoozeMinutes, DEFAULT_SETTINGS.snoozeMinutes, 1, 120),
      snoozePostCount: clampNumber(settings.snoozePostCount, DEFAULT_SETTINGS.snoozePostCount, 1, 100),
      snoozeLimitPerSession: clampNumber(settings.snoozeLimitPerSession, DEFAULT_SETTINGS.snoozeLimitPerSession, 0, 10),
      showCountdown: settings.showCountdown !== false,
      limitMode: normalizeOption(settings.limitMode, ["posts", "time"], DEFAULT_SETTINGS.limitMode),
      timeLimitMinutes: clampNumber(settings.timeLimitMinutes, DEFAULT_SETTINGS.timeLimitMinutes, 1, 1440),
      pauseTimerWhenTabHidden: settings.pauseTimerWhenTabHidden !== false,
      subredditMode: normalizeOption(settings.subredditMode, ["all", "only_listed", "exclude_listed"], DEFAULT_SETTINGS.subredditMode),
      subredditAllowlist: normalizeSubredditList(settings.subredditAllowlist),
      subredditBlocklist: normalizeSubredditList(settings.subredditBlocklist),
      warningEnabled: settings.warningEnabled !== false,
      warningThresholdPercent: clampNumber(settings.warningThresholdPercent, DEFAULT_SETTINGS.warningThresholdPercent, 1, 99),
      breakLinkUrl: parseBreakLinkUrl(settings.breakLinkUrl),
      breakLinkLabel: String(settings.breakLinkLabel || "").trim().slice(0, 40)
    };
  }

  function parseBreakLinkUrl(value) {
    try {
      const url = new URL(String(value || "").trim());
      return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
    } catch {
      return "";
    }
  }

  function normalizeOption(value, allowedValues, fallback) {
    return allowedValues.includes(value) ? value : fallback;
  }

  function normalizeSubredditList(value) {
    const rawItems = Array.isArray(value) ? value : String(value || "").split(",");
    const items = rawItems
      .map((item) => String(item).trim().toLowerCase().replace(/^r\//, ""))
      .filter(Boolean);

    return Array.from(new Set(items));
  }

  function clampNumber(value, fallback, min, max) {
    const parsed = Number.parseInt(value, 10);

    if (Number.isNaN(parsed)) {
      return fallback;
    }

    return Math.max(min, Math.min(max, parsed));
  }

  function normalizeLocalState(state) {
    const normalized = state && typeof state === "object" ? state : {};
    return {
      globalLockedUntil: Number(normalized.globalLockedUntil) || null,
      lastKnownRoute: normalized.lastKnownRoute && typeof normalized.lastKnownRoute === "object"
        ? normalized.lastKnownRoute
        : null,
      routes: normalized.routes && typeof normalized.routes === "object"
        ? normalized.routes
        : {}
    };
  }

  function normalizeRouteSession(session) {
    const normalized = session && typeof session === "object" ? session : {};
    return {
      seenPostIds: Array.isArray(normalized.seenPostIds) ? normalized.seenPostIds.filter(Boolean) : [],
      viewedPostCount: Number(normalized.viewedPostCount) || 0,
      sessionStartedAt: Number(normalized.sessionStartedAt) || Date.now(),
      lastActivityAt: Number(normalized.lastActivityAt) || Date.now(),
      activeSeconds: Number(normalized.activeSeconds) || 0,
      lastActiveTickAt: Number(normalized.lastActiveTickAt) || null,
      warningShown: normalized.warningShown === true,
      snoozedUntil: Number(normalized.snoozedUntil) || null,
      postSnoozeAllowance: Number(normalized.postSnoozeAllowance) || 0,
      snoozesUsed: Number(normalized.snoozesUsed) || 0
    };
  }

  function createRouteSession(now) {
    return {
      seenPostIds: [],
      viewedPostCount: 0,
      sessionStartedAt: now,
      lastActivityAt: now,
      activeSeconds: 0,
      lastActiveTickAt: null,
      warningShown: false,
      snoozedUntil: null,
      postSnoozeAllowance: 0,
      snoozesUsed: 0
    };
  }

  function getRouteInfo(pathname = window.location.pathname) {
    const path = pathname.replace(/\/+$/, "") || "/";
    const sort = "(?:/(?:best|hot|new|top|rising|controversial))?";

    if (path === "/" || /^\/(?:home|best|hot|new|top|rising|controversial)$/i.test(path)) {
      return { type: "HOME", countable: true, key: "home", label: "Reddit home" };
    }

    if (path === "/popular") {
      return { type: "POPULAR", countable: true, key: "popular", label: "Popular" };
    }

    if (path === "/all") {
      return { type: "ALL", countable: true, key: "all", label: "All" };
    }

    if (path.includes("/comments/")) {
      return { type: "POST_DETAIL", countable: false, key: "post-detail", label: "Post detail" };
    }

    if (path === "/search") {
      return { type: "SEARCH", countable: true, key: "search", label: "Reddit search" };
    }

    const subredditMatch = path.match(new RegExp(`^/r/([\\w-]+(?:\\+[\\w-]+)*)${sort}$`, "i"));
    if (subredditMatch) {
      const subreddit = subredditMatch[1].toLowerCase();
      return {
        type: "SUBREDDIT",
        countable: true,
        key: `subreddit:${subreddit}`,
        label: `r/${subreddit}`
      };
    }

    const customFeedMatch = path.match(new RegExp(`^/(?:(?:user|u)/([\\w-]+)|(me))/m/([\\w-]+)${sort}$`, "i"));
    if (customFeedMatch) {
      const owner = (customFeedMatch[1] || customFeedMatch[2]).toLowerCase();
      const feed = customFeedMatch[3].toLowerCase();
      return {
        type: "CUSTOM_FEED",
        countable: true,
        key: `multi:${owner}/${feed}`,
        label: `m/${feed}`
      };
    }

    return { type: "UNKNOWN", countable: false, key: "unknown", label: "Reddit" };
  }

  function getRedditRoute(pathname = window.location.pathname) {
    return getRouteInfo(pathname).type;
  }

  function getRouteRuleNames(route) {
    if (route.key === "home") {
      return ["home", "frontpage", "front-page", "front page"];
    }

    if (route.key === "search") {
      return ["search"];
    }

    if (route.key === "popular") {
      return ["popular"];
    }

    if (route.key === "all") {
      return ["all"];
    }

    if (route.key.startsWith("subreddit:")) {
      const subreddit = route.key.replace("subreddit:", "");
      return [subreddit];
    }

    return [route.key];
  }

  function getElementSurfaceColor(element) {
    let current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE) {
      const color = parseCssColor(window.getComputedStyle(current).backgroundColor);
      if (color && color.a > 0.5) {
        return color;
      }
      current = current.parentElement;
    }

    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? { r: 11, g: 20, b: 22, a: 1 }
      : { r: 255, g: 255, b: 255, a: 1 };
  }

  function parseCssColor(value) {
    const color = String(value || "").trim();
    if (!color || color === "transparent") {
      return null;
    }

    const match = color.match(/^rgba?\(([^)]+)\)$/i);
    if (!match) {
      return null;
    }

    const parts = match[1].split(",").map((part) => part.trim());
    if (parts.length < 3) {
      return null;
    }

    const r = Number.parseFloat(parts[0]);
    const g = Number.parseFloat(parts[1]);
    const b = Number.parseFloat(parts[2]);
    const a = parts.length >= 4 ? Number.parseFloat(parts[3]) : 1;
    if (![r, g, b, a].every(Number.isFinite)) {
      return null;
    }

    return { r, g, b, a };
  }

  function isDarkColor(color) {
    const channel = (value) => {
      const normalized = Math.max(0, Math.min(255, value)) / 255;
      return normalized <= 0.03928
        ? normalized / 12.92
        : ((normalized + 0.055) / 1.055) ** 2.4;
    };

    const luminance = (0.2126 * channel(color.r)) + (0.7152 * channel(color.g)) + (0.0722 * channel(color.b));
    return luminance < 0.45;
  }

  function isLikelyFeedPost(postElement) {
    if (!postElement || !postElement.isConnected || getRedditRoute() === "POST_DETAIL") {
      return false;
    }

    if (postElement.matches(".thing.comment")) {
      return false;
    }

    const isSpecificPostSelector = postElement.matches("shreddit-post, [data-testid=\"post-container\"], .thing.link");
    const hasCommentsPermalink = Boolean(getPostIdFromLink(postElement));

    if (postElement.matches("article[aria-label]") && !isSpecificPostSelector && !hasCommentsPermalink) {
      return false;
    }

    return Boolean(getStablePostId(postElement));
  }

  function getStablePostId(postElement) {
    const linkId = getPostIdFromLink(postElement);
    if (linkId) {
      return `link_${linkId}`;
    }

    const elementId = postElement.id || postElement.getAttribute("data-fullname") || postElement.getAttribute("data-name");
    if (elementId) {
      return `element_${elementId}`;
    }

    const testId = postElement.getAttribute("data-testid");
    if (testId) {
      return `testid_${testId}_${hashString(getTextSignature(postElement))}`;
    }

    const signature = getTextSignature(postElement);
    if (!signature) {
      return "";
    }

    return `hash_${hashString(signature)}`;
  }

  function getPostIdFromLink(postElement) {
    const hrefs = [];

    if (postElement.href) {
      hrefs.push(postElement.href);
    }

    for (const link of postElement.querySelectorAll("a[href]")) {
      hrefs.push(link.href);
    }

    for (const href of hrefs) {
      const match = href.match(/\/comments\/([a-z0-9]+)/i);
      if (match) {
        return match[1].toLowerCase();
      }
    }

    return "";
  }

  function getTextSignature(postElement) {
    const title = postElement.querySelector("h1, h2, h3, [slot=\"title\"], .title")?.textContent || "";
    const link = postElement.querySelector("a[href]")?.href || "";
    const text = `${title} ${link} ${postElement.textContent || ""}`;
    return text.trim().replace(/\s+/g, " ").slice(0, 220);
  }

  function hashString(value) {
    let hash = 0;

    for (let index = 0; index < value.length; index += 1) {
      hash = ((hash << 5) - hash) + value.charCodeAt(index);
      hash |= 0;
    }

    return Math.abs(hash).toString(36);
  }

  function formatMinutes(ms) {
    const minutes = Math.max(1, Math.ceil(ms / 60000));
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }

  function formatClock(ms) {
    const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = String(totalSeconds % 60).padStart(2, "0");
    return hours > 0
      ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
      : `${minutes}:${seconds}`;
  }

  function createButton(label, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
  }

  function isTextEntry(node) {
    return node instanceof Element && (node.matches("input, textarea") || node.isContentEditable);
  }

  function getPageTheme() {
    const probe = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2) || document.body;
    return isDarkColor(getElementSurfaceColor(probe)) ? "dark" : "light";
  }
})();
