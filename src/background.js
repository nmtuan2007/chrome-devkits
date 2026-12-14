import { loadSettings, SETTINGS_STORAGE_KEY } from "./settings.js";
import {
  extractHostFromUrl,
  getRootDomain,
  isRestrictedUrl,
  normalizeDomainInput
} from "./domain.js";
import {
  buildCookieUrl,
  filterCookies,
  formatCookiesByType,
  parseImportedCookies
} from "./cookies-codec.js";
import { decodeJwt, isJwt } from "./jwt.js";

const ALARM_KEEPALIVE = "chrome-devkit-mcp-keepalive";
const PING_INTERVAL_MS = 20000;
const MAX_RECONNECT_DELAY_MS = 30000;
const MAX_LOGS_PER_TAB = 400;
const MAX_ACTIVITY_LOGS = 60;

/* ==========================================================================
   Runtime State (ephemeral per Service Worker lifecycle)
   ========================================================================== */

const runtime = {
  settings: null,
  ws: null,
  wsStatus: "disconnected", // disconnected | connecting | connected | error | disabled
  wsError: "",
  isCheckingBridge: false,
  reconnectAttempts: 0,
  reconnectTimer: null,
  pingTimer: null,
  commandsExecuted: 0,
  lastActivityAt: null,
  activityLogs: [],
  attachedTabs: new Map() // tabId -> { tabId, attachedAt, network: Map, networkList: [], consoleLogs: [] }
};

function logActivity(action, status = "ok", detail = "") {
  const entry = {
    id: `${Date.now()}-${Math.random().toString(16).slice(2, 7)}`,
    time: new Date().toISOString(),
    action,
    status,
    detail: String(detail || "").slice(0, 240)
  };
  runtime.activityLogs.unshift(entry);
  if (runtime.activityLogs.length > MAX_ACTIVITY_LOGS) {
    runtime.activityLogs.length = MAX_ACTIVITY_LOGS;
  }
  runtime.lastActivityAt = entry.time;
  broadcastStatusToPopup();
}

function getDebuggerSummary() {
  const tabs = [];
  for (const [tabId, info] of runtime.attachedTabs.entries()) {
    tabs.push({
      tabId,
      attachedAt: info.attachedAt,
      networkCount: info.networkList.length,
      consoleCount: info.consoleLogs.length
    });
  }
  return tabs;
}

function getStatusSnapshot() {
  return {
    wsStatus: runtime.wsStatus,
    wsError: runtime.wsError,
    bridgeUrl: runtime.settings?.mcpBridgeUrl || "ws://127.0.0.1:17389",
    mcpEnabled: Boolean(runtime.settings?.mcpEnabled),
    mcpReadOnly: Boolean(runtime.settings?.mcpReadOnly),
    autoAttachDebugger: Boolean(runtime.settings?.mcpAutoAttachDebugger),
    commandsExecuted: runtime.commandsExecuted,
    lastActivityAt: runtime.lastActivityAt,
    attachedTabs: getDebuggerSummary(),
    activityLogs: runtime.activityLogs.slice(0, 25)
  };
}

function broadcastStatusToPopup() {
  try {
    chrome.runtime.sendMessage({ type: "MCP_STATUS_UPDATE", status: getStatusSnapshot() }).catch(() => {});
  } catch {
    // Popup is not open
  }
}

async function updateBadge() {
  try {
    const attachedCount = runtime.attachedTabs.size;
    if (attachedCount > 0 && runtime.wsStatus === "connected") {
      await chrome.action.setBadgeText({ text: "FULL" });
      await chrome.action.setBadgeBackgroundColor({ color: "#059669" });
    } else if (attachedCount > 0) {
      await chrome.action.setBadgeText({ text: "DBG" });
      await chrome.action.setBadgeBackgroundColor({ color: "#0284c7" });
    } else if (runtime.wsStatus === "connected") {
      await chrome.action.setBadgeText({ text: "MCP" });
      await chrome.action.setBadgeBackgroundColor({ color: "#10b981" });
    } else if (runtime.settings?.mcpEnabled) {
      await chrome.action.setBadgeText({ text: "OFF" });
      await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
    } else {
      await chrome.action.setBadgeText({ text: "" });
    }
  } catch {
    // ignore badge errors
  }
}

/* ==========================================================================
   Tab Resolution Helpers
   ========================================================================== */

async function resolveTab(tabId) {
  if (typeof tabId === "number" && Number.isInteger(tabId)) {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} not found.`);
    return tab;
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active) return active;
  const [anyActive] = await chrome.tabs.query({ active: true });
  if (anyActive) return anyActive;
  const all = await chrome.tabs.query({});
  if (all.length > 0) return all[0];
  throw new Error("No open browser tab found.");
}

function assertScriptableTab(tab) {
  if (!tab?.id) throw new Error("Invalid tab.");
  if (isRestrictedUrl(tab.url || "")) {
    throw new Error(`Chrome restricts actions on internal URL: ${tab.url || "(unknown)"}`);
  }
}

function assertWriteAllowed(capability = "write") {
  if (runtime.settings?.mcpReadOnly) {
    throw new Error("MCP is in Read-Only mode. Disable Read-Only in Chrome DevKit to write or execute.");
  }
  if (capability === "cookies" && runtime.settings?.mcpAllowCookiesWrite === false) {
    throw new Error("Cookie write permission via MCP is disabled in settings.");
  }
  if (capability === "eval" && runtime.settings?.mcpAllowJsEval === false) {
    throw new Error("JavaScript execution permission via MCP is disabled in settings.");
  }
  if (capability === "debugger" && runtime.settings?.mcpAllowDebugger === false) {
    throw new Error("DevTools/Debugger permission via MCP is disabled in settings.");
  }
}

/* ==========================================================================
   Chrome Debugger (CDP) Session & Capture Manager
   ========================================================================== */

function ensureTabLogStore(tabId) {
  let entry = runtime.attachedTabs.get(tabId);
  if (!entry) {
    entry = {
      tabId,
      attachedAt: new Date().toISOString(),
      networkMap: new Map(),
      networkList: [],
      consoleLogs: []
    };
    runtime.attachedTabs.set(tabId, entry);
  }
  return entry;
}

function pushBounded(arr, item, max = MAX_LOGS_PER_TAB) {
  arr.push(item);
  if (arr.length > max) {
    arr.splice(0, arr.length - max);
  }
}

async function sendCdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function attachDebugger(tabId) {
  const tab = await resolveTab(tabId);
  assertScriptableTab(tab);

  if (runtime.attachedTabs.has(tab.id)) {
    return {
      attached: true,
      alreadyAttached: true,
      tabId: tab.id,
      url: tab.url,
      title: tab.title
    };
  }

  try {
    await chrome.debugger.attach({ tabId: tab.id }, "1.3");
  } catch (err) {
    const msg = err?.message || String(err);
    if (msg.includes("Another debugger is already attached")) {
      throw new Error(
        "F12 DevTools or another debugger is already attached to this tab. Close F12 DevTools on that tab and try again."
      );
    }
    throw new Error(`Unable to attach DevTools debugger: ${msg}`);
  }

  ensureTabLogStore(tab.id);

  try {
    await Promise.all([
      sendCdp(tab.id, "Network.enable", { maxTotalBufferSize: 10000000, maxResourceBufferSize: 5000000 }),
      sendCdp(tab.id, "Runtime.enable"),
      sendCdp(tab.id, "Log.enable"),
      sendCdp(tab.id, "Page.enable"),
      sendCdp(tab.id, "DOM.enable")
    ]);
  } catch (err) {
    await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
    runtime.attachedTabs.delete(tab.id);
    throw new Error(`Attached debugger, but failed to initialize CDP domains: ${err.message}`);
  }

  logActivity("devtools_attach", "ok", `Tab #${tab.id} (${tab.url})`);
  await updateBadge();
  broadcastStatusToPopup();

  return {
    attached: true,
    alreadyAttached: false,
    tabId: tab.id,
    url: tab.url,
    title: tab.title
  };
}

async function detachDebugger(tabId) {
  const tab = await resolveTab(tabId);
  if (!runtime.attachedTabs.has(tab.id)) {
    return { attached: false, wasAttached: false, tabId: tab.id };
  }
  try {
    await chrome.debugger.detach({ tabId: tab.id });
  } catch {
    // ignore if already detached
  }
  runtime.attachedTabs.delete(tab.id);
  logActivity("devtools_detach", "ok", `Tab #${tab.id}`);
  await updateBadge();
  broadcastStatusToPopup();
  return { attached: false, wasAttached: true, tabId: tab.id };
}

async function ensureDebuggerAttached(tabId) {
  const tab = await resolveTab(tabId);
  if (runtime.attachedTabs.has(tab.id)) return tab;
  if (runtime.settings?.mcpAllowDebugger === false) {
    throw new Error("DevTools/Debugger permission is disabled in Chrome DevKit settings.");
  }
  if (!runtime.settings?.mcpAutoAttachDebugger) {
    throw new Error(
      "DevTools Debugger is not enabled on this tab. Click 'Enable DevTools' in the popup or call devtools_toggle."
    );
  }
  await attachDebugger(tab.id);
  return tab;
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source?.tabId && runtime.attachedTabs.has(source.tabId)) {
    runtime.attachedTabs.delete(source.tabId);
    logActivity("devtools_detached", "warn", `Tab #${source.tabId}: ${reason}`);
    updateBadge();
    broadcastStatusToPopup();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (runtime.attachedTabs.has(tabId)) {
    runtime.attachedTabs.delete(tabId);
    updateBadge();
    broadcastStatusToPopup();
  }
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source?.tabId;
  if (!tabId) return;
  const store = runtime.attachedTabs.get(tabId);
  if (!store) return;

  if (method === "Network.requestWillBeSent") {
    const req = {
      requestId: params.requestId,
      url: params.request?.url || "",
      method: params.request?.method || "GET",
      resourceType: params.type || "Other",
      requestHeaders: params.request?.headers || {},
      hasPostData: Boolean(params.request?.hasPostData),
      postData: params.request?.postData ? String(params.request.postData).slice(0, 8000) : undefined,
      initiator: params.initiator?.type || "",
      timestamp: Date.now(),
      status: null,
      statusText: "",
      mimeType: "",
      responseHeaders: null,
      encodedDataLength: null,
      failed: false,
      errorText: ""
    };
    store.networkMap.set(params.requestId, req);
    pushBounded(store.networkList, req, MAX_LOGS_PER_TAB);
    if (store.networkMap.size > MAX_LOGS_PER_TAB * 1.5) {
      const keep = new Set(store.networkList.map((r) => r.requestId));
      for (const k of store.networkMap.keys()) {
        if (!keep.has(k)) store.networkMap.delete(k);
      }
    }
  } else if (method === "Network.responseReceived") {
    const req = store.networkMap.get(params.requestId);
    if (req) {
      req.status = params.response?.status ?? null;
      req.statusText = params.response?.statusText || "";
      req.mimeType = params.response?.mimeType || "";
      req.responseHeaders = params.response?.headers || {};
      req.remoteIPAddress = params.response?.remoteIPAddress || "";
    }
  } else if (method === "Network.loadingFinished") {
    const req = store.networkMap.get(params.requestId);
    if (req) {
      req.encodedDataLength = params.encodedDataLength ?? null;
      req.finished = true;
    }
  } else if (method === "Network.loadingFailed") {
    const req = store.networkMap.get(params.requestId);
    if (req) {
      req.failed = true;
      req.errorText = params.errorText || "Failed";
    }
  } else if (method === "Runtime.consoleAPICalled") {
    const argsText = (params.args || [])
      .map((a) => {
        if ("value" in a) {
          return typeof a.value === "string" ? a.value : JSON.stringify(a.value);
        }
        return a.description || a.unserializableValue || `[${a.type}]`;
      })
      .join(" ");
    pushBounded(store.consoleLogs, {
      source: "console",
      level: params.type || "log",
      text: argsText.slice(0, 4000),
      timestamp: Date.now(),
      url: params.stackTrace?.callFrames?.[0]?.url || "",
      lineNumber: params.stackTrace?.callFrames?.[0]?.lineNumber
    });
  } else if (method === "Runtime.exceptionThrown") {
    const details = params.exceptionDetails || {};
    const text = details.exception?.description || details.text || "Uncaught Exception";
    pushBounded(store.consoleLogs, {
      source: "exception",
      level: "error",
      text: String(text).slice(0, 4000),
      timestamp: Date.now(),
      url: details.url || "",
      lineNumber: details.lineNumber
    });
  } else if (method === "Log.entryAdded") {
    const entry = params.entry || {};
    pushBounded(store.consoleLogs, {
      source: entry.source || "browser",
      level: entry.level || "info",
      text: String(entry.text || "").slice(0, 4000),
      timestamp: Date.now(),
      url: entry.url || "",
      lineNumber: entry.lineNumber
    });
  }
});

/* ==========================================================================
   Extension Command Executors (called by MCP Bridge)
   ========================================================================== */

async function execInTab(tabId, func, args = [], { world = "ISOLATED", allFrames = false } = {}) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames },
    world,
    func,
    args
  });
  if (allFrames) return results;
  return results?.[0]?.result;
}

const COMMAND_HANDLERS = {
  /* --- Browser & Tabs --- */
  async browser_list_tabs() {
    const tabs = await chrome.tabs.query({});
    return {
      tabs: tabs.map((t) => ({
        id: t.id,
        windowId: t.windowId,
        index: t.index,
        active: t.active,
        pinned: t.pinned,
        url: t.url || "",
        title: t.title || "",
        status: t.status || "",
        debuggerAttached: runtime.attachedTabs.has(t.id),
        restricted: isRestrictedUrl(t.url || "")
      }))
    };
  },

  async browser_get_active_tab() {
    const tab = await resolveTab();
    return {
      id: tab.id,
      windowId: tab.windowId,
      url: tab.url || "",
      title: tab.title || "",
      status: tab.status || "",
      incognito: tab.incognito,
      debuggerAttached: runtime.attachedTabs.has(tab.id),
      restricted: isRestrictedUrl(tab.url || ""),
      host: extractHostFromUrl(tab.url || "").host
    };
  },

  async browser_navigate({ tabId, action = "goto", url, waitUntilLoad = true }) {
    assertWriteAllowed("write");
    const tab = await resolveTab(tabId);
    let updatedTab = tab;

    if (action === "reload") {
      await chrome.tabs.reload(tab.id);
    } else if (action === "back") {
      await chrome.tabs.goBack(tab.id);
    } else if (action === "forward") {
      await chrome.tabs.goForward(tab.id);
    } else {
      if (!url || typeof url !== "string") {
        throw new Error("A valid url is required for action='goto'.");
      }
      updatedTab = await chrome.tabs.update(tab.id, { url });
    }

    if (waitUntilLoad) {
      await new Promise((resolve) => {
        const timeout = setTimeout(() => {
          chrome.tabs.onUpdated.removeListener(onUpdated);
          resolve();
        }, 12000);
        function onUpdated(id, info) {
          if (id === tab.id && info.status === "complete") {
            clearTimeout(timeout);
            chrome.tabs.onUpdated.removeListener(onUpdated);
            resolve();
          }
        }
        chrome.tabs.onUpdated.addListener(onUpdated);
      });
    }

    updatedTab = await chrome.tabs.get(tab.id);
    return {
      id: updatedTab.id,
      url: updatedTab.url,
      title: updatedTab.title,
      status: updatedTab.status
    };
  },

  async browser_open_tab({ url = "about:blank", active = true }) {
    assertWriteAllowed("write");
    const tab = await chrome.tabs.create({ url, active });
    return { id: tab.id, windowId: tab.windowId, url: tab.url || url, active: tab.active };
  },

  async browser_close_tab({ tabId }) {
    assertWriteAllowed("write");
    const tab = await resolveTab(tabId);
    await chrome.tabs.remove(tab.id);
    return { closed: true, tabId: tab.id };
  },

  async browser_activate_tab({ tabId }) {
    const tab = await resolveTab(tabId);
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return { activated: true, tabId: tab.id, url: tab.url, title: tab.title };
  },

  async browser_screenshot({ tabId, fullPage = false, format = "png", quality = 90 }) {
    const tab = await resolveTab(tabId);
    if (fullPage) {
      assertWriteAllowed("debugger");
      await ensureDebuggerAttached(tab.id);
      const metrics = await sendCdp(tab.id, "Page.getLayoutMetrics");
      const contentSize = metrics?.cssContentSize || metrics?.contentSize;
      const result = await sendCdp(tab.id, "Page.captureScreenshot", {
        format: format === "jpeg" ? "jpeg" : "png",
        ...(format === "jpeg" ? { quality } : {}),
        captureBeyondViewport: true,
        ...(contentSize
          ? {
              clip: {
                x: 0,
                y: 0,
                width: Math.min(contentSize.width, 16384),
                height: Math.min(contentSize.height, 16384),
                scale: 1
              }
            }
          : {})
      });
      return {
        mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
        dataBase64: result.data,
        fullPage: true,
        tabId: tab.id,
        url: tab.url
      };
    }

    await chrome.tabs.update(tab.id, { active: true });
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: format === "jpeg" ? "jpeg" : "png",
      quality: format === "jpeg" ? quality : undefined
    });
    const base64 = dataUrl.split(",")[1] || "";
    return {
      mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
      dataBase64: base64,
      fullPage: false,
      tabId: tab.id,
      url: tab.url
    };
  },

  async browser_print_pdf({ tabId, landscape = false, printBackground = true }) {
    assertWriteAllowed("debugger");
    const tab = await ensureDebuggerAttached(tabId);
    const res = await sendCdp(tab.id, "Page.printToPDF", {
      landscape,
      printBackground
    });
    return {
      mimeType: "application/pdf",
      dataBase64: res.data,
      tabId: tab.id,
      url: tab.url
    };
  },

  /* --- DOM, Page Inspection & Script Execution --- */
  async page_get_content({ tabId, mode = "snapshot", selector = "", maxChars = 60000 }) {
    const tab = await resolveTab(tabId);
    assertScriptableTab(tab);

    return execInTab(
      tab.id,
      (m, sel, limit) => {
        const target = sel ? document.querySelector(sel) : document.documentElement;
        if (!target) return { found: false, error: `Selector not found: ${sel}` };

        if (m === "html") {
          const html = target.outerHTML || "";
          return {
            found: true,
            url: location.href,
            title: document.title,
            length: html.length,
            truncated: html.length > limit,
            html: html.slice(0, limit)
          };
        }

        if (m === "text") {
          const text = (target.innerText || target.textContent || "").trim();
          return {
            found: true,
            url: location.href,
            title: document.title,
            length: text.length,
            truncated: text.length > limit,
            text: text.slice(0, limit)
          };
        }

        // Default: AI-friendly structured snapshot
        const isVisible = (el) => {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return false;
          const style = getComputedStyle(el);
          return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
        };

        const interactive = [];
        const nodes = target.querySelectorAll(
          "a[href], button, input, select, textarea, [role='button'], [role='link'], [role='textbox'], [contenteditable='true']"
        );
        let idx = 0;
        for (const el of nodes) {
          if (interactive.length >= 150) break;
          if (!isVisible(el)) continue;
          const rect = el.getBoundingClientRect();
          const tag = el.tagName.toLowerCase();
          const label = (
            el.getAttribute("aria-label") ||
            el.innerText ||
            el.getAttribute("placeholder") ||
            el.getAttribute("name") ||
            el.getAttribute("title") ||
            ""
          )
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 100);
          interactive.push({
            index: idx++,
            tag,
            type: el.getAttribute("type") || undefined,
            id: el.id || undefined,
            name: el.getAttribute("name") || undefined,
            role: el.getAttribute("role") || undefined,
            label,
            href: tag === "a" ? el.getAttribute("href") : undefined,
            value: "value" in el && el.type !== "password" ? String(el.value || "").slice(0, 120) : undefined,
            rect: {
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
              w: Math.round(rect.width),
              h: Math.round(rect.height)
            }
          });
        }

        const text = (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
        return {
          found: true,
          url: location.href,
          title: document.title,
          viewport: { width: window.innerWidth, height: window.innerHeight, scrollY: window.scrollY },
          interactiveCount: interactive.length,
          interactiveElements: interactive,
          textLength: text.length,
          textTruncated: text.length > limit,
          text: text.slice(0, limit)
        };
      },
      [mode, selector, maxChars]
    );
  },

  async page_query_elements({ tabId, selector, xpath, limit = 50 }) {
    const tab = await resolveTab(tabId);
    assertScriptableTab(tab);

    return execInTab(
      tab.id,
      (sel, xp, maxItems) => {
        let elements = [];
        if (xp) {
          const snap = document.evaluate(xp, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          for (let i = 0; i < snap.snapshotLength && elements.length < maxItems; i++) {
            const item = snap.snapshotItem(i);
            if (item instanceof Element) elements.push(item);
          }
        } else if (sel) {
          elements = Array.from(document.querySelectorAll(sel)).slice(0, maxItems);
        } else {
          throw new Error("Either selector or xpath is required.");
        }

        return {
          count: elements.length,
          elements: elements.map((el, i) => {
            const rect = el.getBoundingClientRect();
            const attrs = {};
            for (const a of el.attributes) {
              attrs[a.name] = a.value.slice(0, 200);
            }
            return {
              index: i,
              tag: el.tagName.toLowerCase(),
              text: (el.innerText || el.textContent || "").trim().slice(0, 300),
              value: "value" in el ? String(el.value ?? "").slice(0, 300) : undefined,
              attributes: attrs,
              visible: rect.width > 0 && rect.height > 0,
              rect: {
                x: Math.round(rect.left),
                y: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
                centerX: Math.round(rect.left + rect.width / 2),
                centerY: Math.round(rect.top + rect.height / 2)
              }
            };
          })
        };
      },
      [selector || "", xpath || "", limit]
    );
  },

  async page_execute_js({ tabId, code, world = "MAIN", awaitPromise = true }) {
    assertWriteAllowed("eval");
    const tab = await resolveTab(tabId);
    assertScriptableTab(tab);
    if (!code || typeof code !== "string") {
      throw new Error("Missing 'code' parameter.");
    }

    // Prefer CDP Runtime.evaluate for MAIN world when debugger is attached (or auto-attach enabled)
    // because it supports top-level await, async expressions, and bypasses strict page CSP.
    const useCdp =
      world === "MAIN" &&
      (runtime.attachedTabs.has(tab.id) ||
        (runtime.settings?.mcpAllowDebugger && runtime.settings?.mcpAutoAttachDebugger));

    if (useCdp) {
      await ensureDebuggerAttached(tab.id);
      const wrapped = `(async () => {\n${code}\n})()`;
      const res = await sendCdp(tab.id, "Runtime.evaluate", {
        expression: wrapped,
        awaitPromise,
        returnByValue: true,
        userGesture: true
      });
      if (res.exceptionDetails) {
        const errText =
          res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          "JavaScript execution error";
        throw new Error(errText);
      }
      return {
        engine: "cdp-runtime",
        type: res.result?.type,
        value: res.result?.value ?? (res.result?.description ? String(res.result.description) : undefined)
      };
    }

    // Fallback via chrome.scripting.executeScript
    const result = await execInTab(
      tab.id,
      async (source) => {
        try {
          const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
          const fn = new AsyncFunction(source);
          const value = await fn();
          return { ok: true, value };
        } catch (err) {
          return { ok: false, error: err?.message || String(err) };
        }
      },
      [code],
      { world }
    );
    if (!result?.ok) {
      throw new Error(
        result?.error ||
          "JS execution failed (page CSP may block eval — enable DevTools debugger to bypass CSP)."
      );
    }
    return { engine: `scripting-${world.toLowerCase()}`, value: result.value };
  },

  async page_interact({
    tabId,
    action,
    selector,
    value = "",
    key = "",
    x,
    y,
    scrollX = 0,
    scrollY = 400,
    timeoutMs = 8000,
    preferCdp = true
  }) {
    assertWriteAllowed("write");
    const tab = await resolveTab(tabId);
    assertScriptableTab(tab);

    if (action === "wait_for_selector") {
      if (!selector) throw new Error("Selector is required for wait_for_selector.");
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = await execInTab(
          tab.id,
          (sel) => Boolean(document.querySelector(sel)),
          [selector]
        );
        if (found) return { found: true, selector };
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for selector: ${selector}`);
    }

    if (action === "scroll") {
      return execInTab(
        tab.id,
        (sel, sx, sy) => {
          if (sel) {
            const el = document.querySelector(sel);
            if (!el) throw new Error(`Selector not found: ${sel}`);
            el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
            return { scrolled: true, target: sel };
          }
          window.scrollBy(sx, sy);
          return { scrolled: true, scrollX: window.scrollX, scrollY: window.scrollY };
        },
        [selector || "", scrollX, scrollY]
      );
    }

    const canUseCdp =
      preferCdp &&
      (runtime.attachedTabs.has(tab.id) ||
        (runtime.settings?.mcpAllowDebugger && runtime.settings?.mcpAutoAttachDebugger));

    // Resolve coordinates if selector is given
    let coords = typeof x === "number" && typeof y === "number" ? { x, y } : null;
    if (selector && (!coords || action === "fill" || action === "select" || action === "check")) {
      coords = await execInTab(
        tab.id,
        (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
          const rect = el.getBoundingClientRect();
          return {
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2)
          };
        },
        [selector]
      );
      if (!coords) throw new Error(`Element not found: ${selector}`);
    }

    // CDP Trusted Input for mouse/keyboard actions
    if (canUseCdp && ["click", "dblclick", "hover", "press_key", "type"].includes(action)) {
      await ensureDebuggerAttached(tab.id);

      if (action === "hover" && coords) {
        await sendCdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: coords.x, y: coords.y });
        return { ok: true, engine: "cdp", action, coords };
      }

      if ((action === "click" || action === "dblclick") && coords) {
        const clickCount = action === "dblclick" ? 2 : 1;
        await sendCdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: coords.x, y: coords.y });
        await sendCdp(tab.id, "Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: coords.x,
          y: coords.y,
          button: "left",
          clickCount
        });
        await sendCdp(tab.id, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: coords.x,
          y: coords.y,
          button: "left",
          clickCount
        });
        return { ok: true, engine: "cdp", action, coords };
      }

      if (action === "type") {
        if (coords) {
          await sendCdp(tab.id, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: coords.x,
            y: coords.y,
            button: "left",
            clickCount: 1
          });
          await sendCdp(tab.id, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: coords.x,
            y: coords.y,
            button: "left",
            clickCount: 1
          });
        }
        await sendCdp(tab.id, "Input.insertText", { text: String(value) });
        return { ok: true, engine: "cdp", action, length: String(value).length };
      }

      if (action === "press_key") {
        const k = key || value || "Enter";
        await sendCdp(tab.id, "Input.dispatchKeyEvent", { type: "keyDown", key: k });
        await sendCdp(tab.id, "Input.dispatchKeyEvent", { type: "keyUp", key: k });
        return { ok: true, engine: "cdp", action, key: k };
      }
    }

    // DOM fallback (and React/Vue-safe fill/select/check)
    return execInTab(
      tab.id,
      (act, sel, val, k) => {
        const el = sel ? document.querySelector(sel) : document.activeElement;
        if (!el) throw new Error(`Element not found: ${sel}`);
        el.scrollIntoView({ behavior: "instant", block: "center" });

        if (act === "click" || act === "dblclick") {
          el.focus?.();
          el.click();
          if (act === "dblclick") {
            el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
          }
          return { ok: true, engine: "dom", action: act };
        }

        if (act === "hover") {
          el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
          return { ok: true, engine: "dom", action: act };
        }

        if (act === "fill" || act === "type") {
          el.focus?.();
          if (el.isContentEditable) {
            el.textContent = act === "fill" ? String(val) : (el.textContent || "") + String(val);
            el.dispatchEvent(new InputEvent("input", { bubbles: true, data: String(val) }));
          } else {
            const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            const nextVal = act === "fill" ? String(val) : `${el.value || ""}${val}`;
            if (setter) setter.call(el, nextVal);
            else el.value = nextVal;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          }
          return { ok: true, engine: "dom", action: act };
        }

        if (act === "select") {
          el.value = String(val);
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, engine: "dom", action: act, value: el.value };
        }

        if (act === "check") {
          el.checked = val === "" ? true : Boolean(val);
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, engine: "dom", action: act, checked: el.checked };
        }

        if (act === "press_key") {
          const keyName = k || val || "Enter";
          el.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true }));
          el.dispatchEvent(new KeyboardEvent("keyup", { key: keyName, bubbles: true }));
          return { ok: true, engine: "dom", action: act, key: keyName };
        }

        throw new Error(`Unsupported action: ${act}`);
      },
      [action, selector || "", value, key]
    );
  },

  async page_upload_file({ tabId, selector, files }) {
    assertWriteAllowed("debugger");
    if (!selector) throw new Error("Selector for <input type='file'> is required.");
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error("An array of absolute local file paths is required.");
    }
    const tab = await ensureDebuggerAttached(tabId);
    const { root } = await sendCdp(tab.id, "DOM.getDocument", { depth: -1 });
    const { nodeId } = await sendCdp(tab.id, "DOM.querySelector", {
      nodeId: root.nodeId,
      selector
    });
    if (!nodeId) throw new Error(`Node not found for selector: ${selector}`);
    await sendCdp(tab.id, "DOM.setFileInputFiles", {
      nodeId,
      files
    });
    return { uploaded: true, selector, files, tabId: tab.id };
  },

  async page_fetch({ tabId, url, method = "GET", headers = {}, body, inPageContext = true }) {
    if (method.toUpperCase() !== "GET" && method.toUpperCase() !== "HEAD") {
      assertWriteAllowed("write");
    }
    if (!url) throw new Error("Missing URL.");

    if (inPageContext) {
      const tab = await resolveTab(tabId);
      assertScriptableTab(tab);
      return execInTab(
        tab.id,
        async (reqUrl, reqMethod, reqHeaders, reqBody) => {
          const opts = {
            method: reqMethod,
            headers: reqHeaders || {},
            credentials: "include"
          };
          if (reqBody !== undefined && reqBody !== null && reqMethod.toUpperCase() !== "GET" && reqMethod.toUpperCase() !== "HEAD") {
            opts.body = typeof reqBody === "string" ? reqBody : JSON.stringify(reqBody);
          }
          const res = await fetch(reqUrl, opts);
          const respHeaders = {};
          res.headers.forEach((v, k) => {
            respHeaders[k] = v;
          });
          const text = await res.text();
          return {
            ok: res.ok,
            status: res.status,
            statusText: res.statusText,
            url: res.url,
            headers: respHeaders,
            bodyLength: text.length,
            body: text.slice(0, 100000)
          };
        },
        [url, method, headers, body ?? null]
      );
    }

    // Extension background fetch (bypasses CORS)
    const opts = { method, headers: headers || {} };
    if (body !== undefined && body !== null && method.toUpperCase() !== "GET" && method.toUpperCase() !== "HEAD") {
      opts.body = typeof body === "string" ? body : JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    const respHeaders = {};
    res.headers.forEach((v, k) => {
      respHeaders[k] = v;
    });
    const text = await res.text();
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      url: res.url,
      headers: respHeaders,
      bodyLength: text.length,
      body: text.slice(0, 100000)
    };
  },

  /* --- Cookies, Storage & JWT --- */
  async cookies_get({ tabId, domain, useRootDomain = true, format = "json" }) {
    let targetDomain = normalizeDomainInput(domain || "");
    let contextUrl = "";
    if (!targetDomain) {
      const tab = await resolveTab(tabId);
      contextUrl = tab.url || "";
      const info = extractHostFromUrl(contextUrl);
      if (!info.valid) throw new Error("Active tab does not have a valid HTTP/HTTPS domain.");
      targetDomain = useRootDomain ? getRootDomain(info.host) : info.host;
    }

    const raw = await chrome.cookies.getAll({ domain: targetDomain });
    const filtered = filterCookies(raw, {
      includeSessionCookies: true,
      includeExpiredCookies: false,
      includeSubdomains: true
    });

    const formatted =
      format === "json"
        ? undefined
        : formatCookiesByType(format, filtered, {
            url: contextUrl || `https://${targetDomain}/`,
            netscapeHeader: true
          });

    return {
      domain: targetDomain,
      count: filtered.length,
      cookies: format === "json" ? filtered : undefined,
      formatted
    };
  },

  async cookies_set({ cookies, rawImportText, fallbackUrl }) {
    assertWriteAllowed("cookies");
    let list = Array.isArray(cookies) ? cookies : [];
    const warnings = [];

    if (rawImportText) {
      let url = fallbackUrl;
      if (!url) {
        const tab = await resolveTab().catch(() => null);
        url = tab?.url || "";
      }
      const parsed = parseImportedCookies(rawImportText, url);
      list = parsed.cookies;
      warnings.push(...parsed.warnings);
    }

    if (!list.length) {
      throw new Error("No valid cookies to write.");
    }

    const results = [];
    for (const item of list) {
      const domain = item.domain;
      const path = item.path || "/";
      const secure = Boolean(item.secure);
      const payload = {
        url: item.url || buildCookieUrl(domain, path, secure),
        name: String(item.name),
        value: item.value !== undefined ? String(item.value) : "",
        domain,
        path,
        secure,
        httpOnly: Boolean(item.httpOnly)
      };
      if (item.expirationDate) payload.expirationDate = Number(item.expirationDate);
      if (item.sameSite) payload.sameSite = item.sameSite;
      const saved = await chrome.cookies.set(payload);
      results.push({ name: item.name, saved: Boolean(saved) });
    }

    return { count: results.length, results, warnings };
  },

  async cookies_delete({ tabId, domain, name }) {
    assertWriteAllowed("cookies");
    let targetDomain = normalizeDomainInput(domain || "");
    if (!targetDomain) {
      const tab = await resolveTab(tabId);
      const info = extractHostFromUrl(tab.url || "");
      if (!info.valid) throw new Error("Unable to determine domain for cookie deletion.");
      targetDomain = getRootDomain(info.host);
    }

    const list = await chrome.cookies.getAll({ domain: targetDomain });
    const targets = name ? list.filter((c) => c.name === name) : list;
    let removed = 0;
    for (const c of targets) {
      try {
        await chrome.cookies.remove({
          url: buildCookieUrl(c.domain, c.path, c.secure),
          name: c.name,
          storeId: c.storeId
        });
        removed++;
      } catch {
        // ignore individual removal failure
      }
    }
    return { domain: targetDomain, name: name || "*", removed };
  },

  async storage_get({ tabId, includeIndexedDb = false }) {
    const tab = await resolveTab(tabId);
    assertScriptableTab(tab);

    return execInTab(
      tab.id,
      async (withIdb) => {
        const readStore = (store) => {
          const out = {};
          for (let i = 0; i < store.length; i++) {
            const k = store.key(i);
            if (k !== null) out[k] = store.getItem(k);
          }
          return out;
        };
        let indexedDBNames = undefined;
        if (withIdb && indexedDB?.databases) {
          try {
            indexedDBNames = await indexedDB.databases();
          } catch {
            indexedDBNames = [];
          }
        }
        return {
          origin: location.origin,
          localStorage: readStore(window.localStorage),
          sessionStorage: readStore(window.sessionStorage),
          documentCookie: document.cookie,
          indexedDB: indexedDBNames
        };
      },
      [includeIndexedDb]
    );
  },

  async storage_set({ tabId, storageType = "localStorage", entries }) {
    assertWriteAllowed("write");
    const tab = await resolveTab(tabId);
    assertScriptableTab(tab);
    if (!entries || typeof entries !== "object") {
      throw new Error("Object 'entries' { key: value } is required.");
    }
    return execInTab(
      tab.id,
      (type, map) => {
        const store = type === "sessionStorage" ? window.sessionStorage : window.localStorage;
        const keys = Object.keys(map);
        for (const k of keys) {
          store.setItem(k, String(map[k]));
        }
        return { storageType: type, updatedKeys: keys };
      },
      [storageType, entries]
    );
  },

  async storage_delete({ tabId, storageType = "localStorage", keys }) {
    assertWriteAllowed("write");
    const tab = await resolveTab(tabId);
    assertScriptableTab(tab);
    return execInTab(
      tab.id,
      (type, targetKeys) => {
        const store = type === "sessionStorage" ? window.sessionStorage : window.localStorage;
        if (!Array.isArray(targetKeys) || targetKeys.length === 0) {
          const count = store.length;
          store.clear();
          return { storageType: type, cleared: true, removedCount: count };
        }
        for (const k of targetKeys) {
          store.removeItem(k);
        }
        return { storageType: type, removedKeys: targetKeys };
      },
      [storageType, keys || []]
    );
  },

  async jwt_inspect({ tabId, token }) {
    if (token) {
      return { decoded: decodeJwt(token) };
    }
    const tab = await resolveTab(tabId);
    assertScriptableTab(tab);
    const info = extractHostFromUrl(tab.url || "");
    const cookies = info.valid ? await chrome.cookies.getAll({ domain: getRootDomain(info.host) }) : [];
    const storage = await COMMAND_HANDLERS.storage_get({ tabId: tab.id, includeIndexedDb: false });

    const found = [];
    for (const c of cookies) {
      if (isJwt(c.value)) {
        found.push({ source: `cookie:${c.name}`, decoded: decodeJwt(c.value) });
      }
    }
    for (const [storeName, obj] of [
      ["localStorage", storage.localStorage],
      ["sessionStorage", storage.sessionStorage]
    ]) {
      for (const [k, v] of Object.entries(obj || {})) {
        if (isJwt(v)) {
          found.push({ source: `${storeName}:${k}`, decoded: decodeJwt(v) });
        }
      }
    }
    return { url: tab.url, count: found.length, tokens: found };
  },

  async site_clear_data({ tabId, origin, includeCache = false, includeIndexedDb = true }) {
    assertWriteAllowed("cookies");
    const tab = await resolveTab(tabId);
    const targetOrigin = origin || extractHostFromUrl(tab.url || "").origin;
    if (!targetOrigin) throw new Error("Unable to determine origin.");

    await chrome.browsingData.remove(
      { origins: [targetOrigin] },
      {
        cookies: true,
        localStorage: true,
        indexedDB: includeIndexedDb,
        cacheStorage: includeCache,
        cache: includeCache,
        serviceWorkers: true
      }
    );

    if (!isRestrictedUrl(tab.url || "")) {
      await execInTab(tab.id, () => {
        try { window.sessionStorage.clear(); } catch {}
      });
    }

    return { cleared: true, origin: targetOrigin };
  },

  /* --- DevTools / CDP Full Control --- */
  async devtools_status({ tabId }) {
    const tab = await resolveTab(tabId);
    const store = runtime.attachedTabs.get(tab.id);
    return {
      tabId: tab.id,
      url: tab.url,
      attached: Boolean(store),
      autoAttachDebugger: Boolean(runtime.settings?.mcpAutoAttachDebugger),
      networkCount: store?.networkList.length || 0,
      consoleCount: store?.consoleLogs.length || 0,
      allAttachedTabs: getDebuggerSummary()
    };
  },

  async devtools_toggle({ tabId, enabled }) {
    assertWriteAllowed("debugger");
    const tab = await resolveTab(tabId);
    const isAttached = runtime.attachedTabs.has(tab.id);
    const shouldAttach = typeof enabled === "boolean" ? enabled : !isAttached;
    if (shouldAttach) {
      return attachDebugger(tab.id);
    }
    return detachDebugger(tab.id);
  },

  async devtools_get_network({ tabId, urlIncludes = "", method = "", limit = 100, clear = false }) {
    const tab = await resolveTab(tabId);
    const store = runtime.attachedTabs.get(tab.id);
    if (!store) {
      throw new Error("DevTools is not enabled on this tab. Enable DevTools first to capture Network.");
    }
    let items = store.networkList;
    if (urlIncludes) {
      const q = urlIncludes.toLowerCase();
      items = items.filter((r) => r.url.toLowerCase().includes(q));
    }
    if (method) {
      const m = method.toUpperCase();
      items = items.filter((r) => r.method.toUpperCase() === m);
    }
    const sliced = items.slice(-Math.max(1, Math.min(limit, 400)));
    if (clear) {
      store.networkList = [];
      store.networkMap.clear();
    }
    return {
      tabId: tab.id,
      totalCaptured: items.length,
      returned: sliced.length,
      requests: sliced
    };
  },

  async devtools_get_response_body({ tabId, requestId }) {
    if (!requestId) throw new Error("Missing requestId.");
    const tab = await resolveTab(tabId);
    if (!runtime.attachedTabs.has(tab.id)) {
      throw new Error("DevTools is not enabled on this tab.");
    }
    const res = await sendCdp(tab.id, "Network.getResponseBody", { requestId });
    const body = res.body || "";
    return {
      requestId,
      base64Encoded: Boolean(res.base64Encoded),
      length: body.length,
      truncated: body.length > 150000,
      body: body.slice(0, 150000)
    };
  },

  async devtools_get_console({ tabId, level = "", limit = 100, clear = false }) {
    const tab = await resolveTab(tabId);
    const store = runtime.attachedTabs.get(tab.id);
    if (!store) {
      throw new Error("DevTools is not enabled on this tab. Enable DevTools first to capture Console.");
    }
    let items = store.consoleLogs;
    if (level) {
      const l = level.toLowerCase();
      items = items.filter((c) => String(c.level).toLowerCase() === l);
    }
    const sliced = items.slice(-Math.max(1, Math.min(limit, 400)));
    if (clear) {
      store.consoleLogs = [];
    }
    return {
      tabId: tab.id,
      totalCaptured: items.length,
      returned: sliced.length,
      logs: sliced
    };
  },

  async devtools_emulate({ tabId, width, height, deviceScaleFactor = 1, mobile = false, userAgent, offline, latencyMs }) {
    assertWriteAllowed("debugger");
    const tab = await ensureDebuggerAttached(tabId);
    const applied = [];

    if (typeof width === "number" && typeof height === "number") {
      await sendCdp(tab.id, "Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor,
        mobile
      });
      applied.push("deviceMetrics");
    }
    if (userAgent) {
      await sendCdp(tab.id, "Emulation.setUserAgentOverride", { userAgent });
      applied.push("userAgent");
    }
    if (typeof offline === "boolean" || typeof latencyMs === "number") {
      await sendCdp(tab.id, "Network.emulateNetworkConditions", {
        offline: Boolean(offline),
        latency: latencyMs ?? 0,
        downloadThroughput: -1,
        uploadThroughput: -1
      });
      applied.push("networkConditions");
    }
    return { tabId: tab.id, applied };
  },

  async devtools_cdp_command({ tabId, method, params = {} }) {
    assertWriteAllowed("debugger");
    if (!method || typeof method !== "string") {
      throw new Error("CDP method name is required, e.g. 'DOM.getDocument' or 'Page.reload'.");
    }
    const tab = await ensureDebuggerAttached(tabId);
    const result = await sendCdp(tab.id, method, params || {});
    return { tabId: tab.id, method, result: result ?? null };
  },

  /* --- Downloads --- */
  async downloads_start({ url, filename, saveAs = false }) {
    assertWriteAllowed("write");
    if (!url) throw new Error("Missing URL to download.");
    const downloadId = await chrome.downloads.download({
      url,
      filename: filename || undefined,
      saveAs: Boolean(saveAs)
    });
    return { downloadId, url };
  },

  async downloads_list({ limit = 20 }) {
    const items = await chrome.downloads.search({
      limit: Math.max(1, Math.min(limit, 100)),
      orderBy: ["-startTime"]
    });
    return {
      count: items.length,
      downloads: items.map((d) => ({
        id: d.id,
        filename: d.filename,
        url: d.url,
        state: d.state,
        bytesReceived: d.bytesReceived,
        totalBytes: d.totalBytes,
        startTime: d.startTime
      }))
    };
  }
};

/* ==========================================================================
   WebSocket Bridge Client (connects Extension -> Local Node.js Bridge)
   ========================================================================== */

function clearWsTimers() {
  if (runtime.pingTimer) {
    clearInterval(runtime.pingTimer);
    runtime.pingTimer = null;
  }
  if (runtime.reconnectTimer) {
    clearTimeout(runtime.reconnectTimer);
    runtime.reconnectTimer = null;
  }
}

function disconnectBridge(reasonStatus = "disabled") {
  clearWsTimers();
  if (runtime.ws) {
    try {
      runtime.ws.onopen = null;
      runtime.ws.onmessage = null;
      runtime.ws.onerror = null;
      runtime.ws.onclose = null;
      runtime.ws.close(1000, "Extension disconnect");
    } catch {
      // ignore close errors
    }
    runtime.ws = null;
  }
  runtime.wsStatus = reasonStatus;
  updateBadge();
  broadcastStatusToPopup();
}

function scheduleReconnect() {
  if (!runtime.settings?.mcpEnabled) return;
  if (runtime.reconnectTimer) return;
  const delay = Math.min(1000 * Math.pow(1.6, runtime.reconnectAttempts), MAX_RECONNECT_DELAY_MS);
  runtime.reconnectAttempts = Math.min(runtime.reconnectAttempts + 1, 10);
  runtime.reconnectTimer = setTimeout(() => {
    runtime.reconnectTimer = null;
    connectBridge();
  }, delay);
}

function sendWs(payload) {
  if (runtime.ws && runtime.ws.readyState === WebSocket.OPEN) {
    runtime.ws.send(JSON.stringify(payload));
  }
}

async function handleBridgeMessage(rawData) {
  let msg;
  try {
    msg = JSON.parse(rawData);
  } catch {
    return;
  }

  if (msg.type === "pong" || msg.type === "welcome") {
    return;
  }

  if (msg.type === "auth_error") {
    runtime.wsStatus = "error";
    runtime.wsError = msg.error || "Sai MCP Token";
    logActivity("bridge_auth", "err", runtime.wsError);
    updateBadge();
    broadcastStatusToPopup();
    return;
  }

  if (msg.type === "command" && msg.id && msg.method) {
    const handler = COMMAND_HANDLERS[msg.method];
    if (!handler) {
      sendWs({ type: "response", id: msg.id, ok: false, error: `Unknown command: ${msg.method}` });
      return;
    }

    try {
      const result = await handler(msg.params || {});
      runtime.commandsExecuted++;
      logActivity(msg.method, "ok", msg.params?.selector || msg.params?.url || msg.params?.domain || "");
      sendWs({ type: "response", id: msg.id, ok: true, result });
    } catch (err) {
      const errMsg = err?.message || String(err);
      logActivity(msg.method, "err", errMsg);
      sendWs({ type: "response", id: msg.id, ok: false, error: errMsg });
    }
  }
}

async function isBridgeReachable(wsUrl) {
  try {
    const parsed = new URL(wsUrl);
    const httpProtocol = parsed.protocol === "wss:" ? "https:" : "http:";
    const healthUrl = `${httpProtocol}//${parsed.host}/health`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const res = await fetch(healthUrl, { signal: controller.signal, cache: "no-store" });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

async function connectBridge() {
  runtime.settings = await loadSettings();

  if (!runtime.settings.mcpEnabled) {
    disconnectBridge("disabled");
    return;
  }

  if (runtime.isCheckingBridge) {
    return;
  }

  if (runtime.ws && (runtime.ws.readyState === WebSocket.OPEN || runtime.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  clearWsTimers();
  runtime.isCheckingBridge = true;
  runtime.wsStatus = "connecting";
  runtime.wsError = "";
  updateBadge();
  broadcastStatusToPopup();

  // Pre-flight HTTP check prevents Chromium from spamming net::ERR_CONNECTION_REFUSED
  // into chrome://extensions Errors when the local Node.js bridge has not been started yet.
  const reachable = await isBridgeReachable(runtime.settings.mcpBridgeUrl);
  runtime.isCheckingBridge = false;

  if (!runtime.settings.mcpEnabled) {
    disconnectBridge("disabled");
    return;
  }

  if (!reachable) {
    runtime.wsStatus = "disconnected";
    runtime.wsError = "Local Bridge is not running (start the Node.js bridge or connect from Claude/Codex/Antigravity).";
    updateBadge();
    broadcastStatusToPopup();
    scheduleReconnect();
    return;
  }

  const urlObj = new URL(runtime.settings.mcpBridgeUrl);
  urlObj.pathname = "/extension";
  if (runtime.settings.mcpToken) {
    urlObj.searchParams.set("token", runtime.settings.mcpToken);
  }

  let ws;
  try {
    ws = new WebSocket(urlObj.toString());
  } catch (err) {
    runtime.wsStatus = "error";
    runtime.wsError = err.message;
    updateBadge();
    broadcastStatusToPopup();
    scheduleReconnect();
    return;
  }

  runtime.ws = ws;

  ws.onopen = () => {
    runtime.wsStatus = "connected";
    runtime.wsError = "";
    runtime.reconnectAttempts = 0;
    sendWs({
      type: "hello",
      extensionId: chrome.runtime.id,
      version: chrome.runtime.getManifest().version,
      token: runtime.settings.mcpToken,
      capabilities: Object.keys(COMMAND_HANDLERS)
    });
    logActivity("bridge_connect", "ok", runtime.settings.mcpBridgeUrl);
    updateBadge();
    broadcastStatusToPopup();

    runtime.pingTimer = setInterval(() => {
      sendWs({ type: "ping", ts: Date.now() });
    }, PING_INTERVAL_MS);
  };

  ws.onmessage = (event) => {
    handleBridgeMessage(event.data);
  };

  ws.onerror = () => {
    runtime.wsError = "Could not connect to Local Bridge (Node.js bridge not running or wrong port).";
  };

  ws.onclose = () => {
    clearWsTimers();
    runtime.ws = null;
    if (runtime.settings?.mcpEnabled) {
      runtime.wsStatus = runtime.wsError ? "error" : "disconnected";
      scheduleReconnect();
    } else {
      runtime.wsStatus = "disabled";
    }
    updateBadge();
    broadcastStatusToPopup();
  };
}

/* ==========================================================================
   Lifecycle, Alarms & Popup Messaging
   ========================================================================== */

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_KEEPALIVE) {
    connectBridge();
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes[SETTINGS_STORAGE_KEY]) {
    const prev = changes[SETTINGS_STORAGE_KEY].oldValue || {};
    const next = changes[SETTINGS_STORAGE_KEY].newValue || {};
    runtime.settings = next;
    const connectionChanged =
      prev.mcpEnabled !== next.mcpEnabled ||
      prev.mcpBridgeUrl !== next.mcpBridgeUrl ||
      prev.mcpToken !== next.mcpToken;
    if (connectionChanged) {
      disconnectBridge(next.mcpEnabled ? "disconnected" : "disabled");
      if (next.mcpEnabled) {
        connectBridge();
      }
    } else {
      updateBadge();
      broadcastStatusToPopup();
    }
  }
});

const NATIVE_HOST_NAME = "com.chromedevkit.bridge";

function getBridgePort() {
  try {
    return Number(new URL(runtime.settings?.mcpBridgeUrl || "ws://127.0.0.1:17389").port || 17389);
  } catch {
    return 17389;
  }
}

async function sendNativeHostCommand(action) {
  const port = getBridgePort();
  const token = runtime.settings?.mcpToken || "";
  try {
    const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
      action,
      port,
      token
    });
    return { nativeAvailable: true, response: res };
  } catch (err) {
    const msg = err?.message || String(err);
    const notFound =
      msg.includes("not found") ||
      msg.includes("forbidden") ||
      msg.includes("Access to the specified native messaging host");
    return {
      nativeAvailable: false,
      needsInstall: notFound,
      error: msg
    };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    await ensureInitialized();
    switch (message?.type) {
      case "GET_STATUS":
        if (runtime.settings?.mcpEnabled && runtime.wsStatus !== "connected" && !runtime.isCheckingBridge) {
          connectBridge();
        }
        sendResponse({ ok: true, status: getStatusSnapshot() });
        break;
      case "START_BRIDGE": {
        const nativeRes = await sendNativeHostCommand("start_bridge");
        if (!nativeRes.nativeAvailable || !nativeRes.response?.ok) {
          sendResponse({
            ok: false,
            needsInstall: Boolean(nativeRes.needsInstall),
            extensionId: chrome.runtime.id,
            error: nativeRes.response?.error || nativeRes.error || "Failed to start Local Bridge.",
            status: getStatusSnapshot()
          });
          break;
        }
        if (!runtime.settings?.mcpEnabled) {
          runtime.settings = { ...runtime.settings, mcpEnabled: true };
        }
        disconnectBridge("connecting");
        await connectBridge();
        logActivity("bridge_start", "ok", `PID ${nativeRes.response.pid || "?"}`);
        sendResponse({ ok: true, result: nativeRes.response, status: getStatusSnapshot() });
        break;
      }
      case "STOP_BRIDGE": {
        const nativeRes = await sendNativeHostCommand("stop_bridge");
        if (!nativeRes.nativeAvailable || !nativeRes.response?.ok) {
          sendResponse({
            ok: false,
            needsInstall: Boolean(nativeRes.needsInstall),
            extensionId: chrome.runtime.id,
            error: nativeRes.response?.error || nativeRes.error || "Failed to stop Local Bridge.",
            status: getStatusSnapshot()
          });
          break;
        }
        disconnectBridge("disconnected");
        logActivity("bridge_stop", "ok", `PID ${nativeRes.response.pid || "?"}`);
        sendResponse({ ok: true, result: nativeRes.response, status: getStatusSnapshot() });
        break;
      }
      case "RECONNECT_BRIDGE":
        disconnectBridge("disconnected");
        await connectBridge();
        sendResponse({ ok: true, status: getStatusSnapshot() });
        break;
      case "TOGGLE_DEBUGGER": {
        const res = await COMMAND_HANDLERS.devtools_toggle({
          tabId: message.tabId,
          enabled: message.enabled
        });
        sendResponse({ ok: true, result: res, status: getStatusSnapshot() });
        break;
      }
      case "CLEAR_LOGS": {
        if (typeof message.tabId === "number" && runtime.attachedTabs.has(message.tabId)) {
          const store = runtime.attachedTabs.get(message.tabId);
          store.networkList = [];
          store.networkMap.clear();
          store.consoleLogs = [];
        }
        runtime.activityLogs = [];
        sendResponse({ ok: true, status: getStatusSnapshot() });
        break;
      }
      default:
        sendResponse({ ok: false, error: "Unknown internal message" });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });
  return true;
});

let initPromise = null;
async function ensureInitialized() {
  if (!initPromise) {
    initPromise = (async () => {
      runtime.settings = await loadSettings();
      await chrome.alarms.create(ALARM_KEEPALIVE, { periodInMinutes: 1 });
      await connectBridge();
    })();
  }
  return initPromise;
}

chrome.runtime.onInstalled.addListener(() => {
  ensureInitialized();
});

chrome.runtime.onStartup.addListener(() => {
  ensureInitialized();
});

ensureInitialized();
