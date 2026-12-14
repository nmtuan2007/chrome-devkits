import {
  DEFAULT_SETTINGS,
  FORMAT_META,
  buildDownloadPath,
  generateMcpToken,
  loadSettings,
  resetSettings,
  saveSettings
} from "./settings.js";
import {
  cleanTrackingParams,
  extractHostFromUrl,
  getRootDomain,
  isRestrictedUrl,
  normalizeDomainInput
} from "./domain.js";
import {
  buildCookieUrl,
  filterCookies,
  formatCookiesByType,
  isLikelyAuthCookie,
  parseImportedCookies,
  tryDecodeValue
} from "./cookies-codec.js";
import { decodeJwt, isJwt } from "./jwt.js";
import { getLocale, normalizeLanguage, t } from "./i18n.js";

/* ==========================================================================
   State
   ========================================================================== */

const state = {
  settings: { ...DEFAULT_SETTINGS },
  activeMainTab: "site-data", // site-data | mcp | settings
  activeSiteSubTab: "cookies", // cookies | storage | jwt
  activeTab: null,
  activeHost: "",
  targetDomain: "",
  useRootScope: true,
  selectedFormat: "netscape",
  rawCookies: [],
  filteredCookies: [],
  cookieSearch: "",
  cookieFilter: "all", // all | auth | session
  cookiesLoading: false,
  cookiesError: "",
  expandedCookies: new Set(),

  storageType: "localStorage", // localStorage | sessionStorage
  storageEntries: { localStorage: [], sessionStorage: [] },
  storageSearch: "",
  storageLoading: false,
  storageError: "",
  expandedStorage: new Set(),

  detectedJwts: [],
  clearConfirmArmed: false,
  clearConfirmTimer: null,
  mcpStatus: null
};

/* ==========================================================================
   i18n Helpers
   ========================================================================== */

function currentLang() {
  return normalizeLanguage(state.settings?.language);
}

function tr(key, vars = {}) {
  return t(currentLang(), key, vars);
}

function formatDurationLocalized(ms) {
  const abs = Math.abs(ms);
  const sec = Math.floor(abs / 1000);
  if (sec < 60) return tr("durSec", { n: sec });
  const min = Math.floor(sec / 60);
  if (min < 60) return tr("durMin", { n: min });
  const hr = Math.floor(min / 60);
  if (hr < 48) return tr("durHourMin", { h: hr, m: min % 60 });
  const days = Math.floor(hr / 24);
  return tr("durDayHour", { d: days, h: hr % 24 });
}

function applyTranslations() {
  const lang = currentLang();
  document.documentElement.lang = lang;

  document.querySelectorAll("[data-i18n]").forEach((node) => {
    node.textContent = tr(node.dataset.i18n);
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((node) => {
    node.placeholder = tr(node.dataset.i18nPlaceholder);
  });
  document.querySelectorAll("[data-i18n-title]").forEach((node) => {
    node.title = tr(node.dataset.i18nTitle);
  });
  document.querySelectorAll("[data-i18n-aria]").forEach((node) => {
    node.setAttribute("aria-label", tr(node.dataset.i18nAria));
  });
}

function refreshAllLocalizedViews() {
  applyTranslations();
  syncActiveTabBadge();
  syncDomainBar();
  updatePathPreviews();
  renderCookieList();
  renderStorageList();
  renderDetectedJwts();
  renderJwtOutput($("jwt-input")?.value || "");
  if (state.mcpStatus) renderMcpStatus(state.mcpStatus);

  const tokenInput = $("mcp-token");
  const toggleBtn = $("btn-mcp-toggle-token");
  if (tokenInput && toggleBtn) {
    toggleBtn.textContent = tokenInput.type === "password" ? tr("showBtn") : tr("hideBtn");
  }
}

/* ==========================================================================
   DOM Helpers (XSS-safe)
   ========================================================================== */

const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "className") node.className = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

let toastTimer = null;
function showToast(message, type = "ok") {
  const toastEl = $("toast");
  toastEl.textContent = message;
  toastEl.className = `toast ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.add("hidden");
  }, 2800);
}

async function copyText(text, successMsg = tr("toastCopied")) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg, "ok");
    return true;
  } catch (err) {
    showToast(tr("toastCopyFailed", { error: err.message }), "err");
    return false;
  }
}

/* ==========================================================================
   Modal Controller
   ========================================================================== */

function openModal(title, contentNode) {
  $("modal-title").textContent = title;
  const body = $("modal-body");
  body.replaceChildren(contentNode);
  $("modal-backdrop").classList.remove("hidden");
}

function closeModal() {
  $("modal-backdrop").classList.add("hidden");
  $("modal-body").replaceChildren();
}

/* ==========================================================================
   Theme & Navigation
   ========================================================================== */

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme || "midnight");
  document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.themeChoice === theme);
  });
}

function switchTab(tabId) {
  state.activeMainTab = tabId;
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    const active = btn.dataset.tab === tabId;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `panel-${tabId}`);
  });
}

function switchSiteSubTab(subtabId) {
  state.activeSiteSubTab = subtabId;
  document.querySelectorAll(".sub-tab").forEach((btn) => {
    const active = btn.dataset.subtab === subtabId;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".sub-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `subpanel-${subtabId}`);
  });
}

/* ==========================================================================
   Active Tab & Domain Context
   ========================================================================== */

function syncActiveTabBadge() {
  const badge = $("active-tab-badge");
  if (!badge) return;
  const info = extractHostFromUrl(state.activeTab?.url || "");
  if (info.valid) {
    badge.textContent = info.host;
    badge.title = state.activeTab.url;
  } else {
    badge.textContent = tr("activeTabSystem");
    badge.title = state.activeTab?.url || tr("activeTabNoHttp");
  }
}

async function detectActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state.activeTab = tab || null;
    const info = extractHostFromUrl(tab?.url || "");
    state.activeHost = info.valid ? info.host : "";

    syncActiveTabBadge();

    if (state.activeHost) {
      state.useRootScope = Boolean(state.settings.autoRootDomain);
      state.targetDomain = state.useRootScope
        ? getRootDomain(state.activeHost)
        : state.activeHost;
    }
  } catch {
    state.activeTab = null;
    state.activeHost = "";
    syncActiveTabBadge();
  }
  syncDomainBar();
}

function syncDomainBar() {
  $("domain-input").value = state.targetDomain;
  const scopeBtn = $("btn-toggle-scope");
  scopeBtn.textContent = state.useRootScope ? tr("scopeRoot") : tr("scopeHost");
  scopeBtn.classList.toggle("is-root", state.useRootScope);

  const isPinned =
    Boolean(state.targetDomain) &&
    state.settings.pinnedDomains.includes(state.targetDomain.toLowerCase());
  const pinBtn = $("btn-pin-domain");
  pinBtn.classList.toggle("is-pinned", isPinned);
  pinBtn.title = isPinned ? tr("unpinDomainTitle") : tr("pinDomainTitle");
  pinBtn.setAttribute("aria-label", pinBtn.title);

  renderPinnedDomains();
  updatePathPreviews();
}

function renderPinnedDomains() {
  const row = $("pinned-domains-row");
  const pins = state.settings.pinnedDomains || [];
  if (!pins.length) {
    row.classList.add("hidden");
    row.replaceChildren();
    return;
  }

  row.classList.remove("hidden");
  row.replaceChildren(
    ...pins.map((dom) =>
      el(
        "button",
        {
          type: "button",
          className: `pinned-chip ${dom === state.targetDomain ? "active" : ""}`,
          onClick: () => setTargetDomain(dom, false)
        },
        dom
      )
    )
  );
}

async function setTargetDomain(rawInput, useRoot = state.useRootScope) {
  const normalized = normalizeDomainInput(rawInput);
  state.useRootScope = useRoot;
  state.targetDomain = normalized ? (useRoot ? getRootDomain(normalized) : normalized) : "";
  state.expandedCookies.clear();
  syncDomainBar();
  await loadCookies();
  refreshJwtDetection();
}

/* ==========================================================================
   Path Preview & Settings Binding
   ========================================================================== */

function updatePathPreviews() {
  const domainForPath = state.targetDomain || "example.com";
  const hostForPath = state.activeHost || domainForPath;

  const exportPath = buildDownloadPath(state.settings, {
    domain: domainForPath,
    host: hostForPath,
    format: state.selectedFormat
  });

  $("export-path-preview").textContent = state.settings.alwaysSaveAs
    ? `Save As → ${exportPath.filename}`
    : exportPath.displayPath;

  const settingsDraft = readSettingsDraftFromForm();
  const settingsPreview = buildDownloadPath(settingsDraft, {
    domain: domainForPath,
    host: hostForPath,
    format: settingsDraft.defaultFormat
  });
  $("settings-path-preview").textContent = settingsDraft.alwaysSaveAs
    ? `Save As → ${settingsPreview.filename}`
    : settingsPreview.displayPath;

  const primaryBtnLabel = $("btn-export-primary").querySelector("span");
  primaryBtnLabel.textContent = state.settings.alwaysSaveAs ? tr("saveAsEllipsis") : tr("downloadNow");
}

function populateSettingsForm() {
  const s = state.settings;
  if ($("set-language")) $("set-language").value = normalizeLanguage(s.language);
  $("set-subfolder").value = s.downloadSubfolder;
  $("set-template").value = s.filenameTemplate;
  $("set-default-format").value = s.defaultFormat;
  $("set-conflict").value = s.conflictAction;
  $("set-always-save-as").checked = Boolean(s.alwaysSaveAs);
  $("set-auto-root").checked = Boolean(s.autoRootDomain);
  $("set-include-subdomains").checked = Boolean(s.includeSubdomains);
  $("set-include-session").checked = Boolean(s.includeSessionCookies);
  $("set-include-expired").checked = Boolean(s.includeExpiredCookies);
  $("set-netscape-header").checked = Boolean(s.netscapeHeader);
  applyTheme(s.theme);
  updatePathPreviews();
}

function readSettingsDraftFromForm() {
  return {
    ...state.settings,
    language: $("set-language")?.value || state.settings.language,
    downloadSubfolder: $("set-subfolder").value,
    filenameTemplate: $("set-template").value,
    defaultFormat: $("set-default-format").value,
    conflictAction: $("set-conflict").value,
    alwaysSaveAs: $("set-always-save-as").checked,
    autoRootDomain: $("set-auto-root").checked,
    includeSubdomains: $("set-include-subdomains").checked,
    includeSessionCookies: $("set-include-session").checked,
    includeExpiredCookies: $("set-include-expired").checked,
    netscapeHeader: $("set-netscape-header").checked
  };
}

async function persistSettingsFromForm() {
  const prevLang = currentLang();
  const prevSub = state.settings.includeSubdomains;
  const prevSess = state.settings.includeSessionCookies;
  const prevExp = state.settings.includeExpiredCookies;

  state.settings = await saveSettings(readSettingsDraftFromForm());
  state.selectedFormat = state.settings.defaultFormat;
  syncFormatPills();
  updatePathPreviews();

  if (prevLang !== currentLang()) {
    refreshAllLocalizedViews();
    showToast(tr("toastLanguageUpdated"), "ok");
  }

  if (
    prevSub !== state.settings.includeSubdomains ||
    prevSess !== state.settings.includeSessionCookies ||
    prevExp !== state.settings.includeExpiredCookies
  ) {
    applyCookieFilters();
  }
}

function syncFormatPills() {
  document.querySelectorAll("#export-format-pills .fmt-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.format === state.selectedFormat);
  });
}

/* ==========================================================================
   Cookies Management
   ========================================================================== */

async function loadCookies() {
  state.cookiesLoading = true;
  state.cookiesError = "";
  renderCookieList();

  if (!state.targetDomain) {
    state.cookiesLoading = false;
    state.rawCookies = [];
    state.filteredCookies = [];
    updateCookieStats();
    renderCookieList();
    return;
  }

  try {
    const list = await chrome.cookies.getAll({ domain: state.targetDomain });
    state.rawCookies = (list || []).sort((a, b) => {
      const authDiff = Number(isLikelyAuthCookie(b.name)) - Number(isLikelyAuthCookie(a.name));
      if (authDiff !== 0) return authDiff;
      return a.name.localeCompare(b.name);
    });
    state.cookiesLoading = false;
    applyCookieFilters();
  } catch (err) {
    state.cookiesLoading = false;
    state.cookiesError = err.message || tr("errCookieReadFallback");
    state.rawCookies = [];
    state.filteredCookies = [];
    updateCookieStats();
    renderCookieList();
  }
}

function applyCookieFilters() {
  const base = filterCookies(state.rawCookies, {
    includeSessionCookies: state.settings.includeSessionCookies,
    includeExpiredCookies: state.settings.includeExpiredCookies,
    includeSubdomains: state.settings.includeSubdomains,
    exactHost: state.targetDomain
  });

  const q = state.cookieSearch.trim().toLowerCase();
  state.filteredCookies = base.filter((c) => {
    if (state.cookieFilter === "auth" && !isLikelyAuthCookie(c.name)) return false;
    if (state.cookieFilter === "session" && !(c.session || !c.expirationDate)) return false;
    if (q) {
      const hay = `${c.name}\t${c.value}\t${c.domain}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  updateCookieStats(base);
  renderCookieList();
  refreshJwtDetection();
}

function updateCookieStats(scopedCookies = state.filteredCookies) {
  const list = scopedCookies || [];
  const authCount = list.filter((c) => isLikelyAuthCookie(c.name)).length;
  const httpCount = list.filter((c) => c.httpOnly).length;
  const secCount = list.filter((c) => c.secure).length;

  $("stat-total").textContent = String(list.length);
  $("stat-auth").textContent = String(authCount);
  $("stat-httponly").textContent = String(httpCount);
  $("stat-secure").textContent = String(secCount);
  $("badge-cookies-count").textContent = String(list.length);

  const hasExportable = state.filteredCookies.length > 0;
  $("btn-export-primary").disabled = !hasExportable;
  $("btn-export-save-as").disabled = !hasExportable;
  $("btn-copy-cookies").disabled = !hasExportable;
  $("cookie-danger-bar").classList.toggle("hidden", list.length === 0);
}

function renderCookieList() {
  const container = $("cookie-list-container");

  if (state.cookiesLoading) {
    container.replaceChildren(
      el(
        "div",
        { className: "skeleton-list" },
        el("div", { className: "skeleton-card" }),
        el("div", { className: "skeleton-card" }),
        el("div", { className: "skeleton-card" })
      )
    );
    return;
  }

  if (state.cookiesError) {
    container.replaceChildren(
      el(
        "div",
        { className: "state-box error" },
        el("div", { className: "state-icon" }, "⚠️"),
        el("strong", {}, tr("cookieReadError")),
        el("p", {}, state.cookiesError),
        el(
          "button",
          { type: "button", className: "btn btn-secondary btn-sm", onClick: loadCookies },
          tr("retryBtn")
        )
      )
    );
    return;
  }

  if (!state.targetDomain) {
    container.replaceChildren(
      el(
        "div",
        { className: "state-box" },
        el("div", { className: "state-icon" }, "🌐"),
        el("strong", {}, tr("noDomainTitle")),
        el("p", {}, tr("noDomainDesc"))
      )
    );
    return;
  }

  if (!state.filteredCookies.length) {
    container.replaceChildren(
      el(
        "div",
        { className: "state-box" },
        el("div", { className: "state-icon" }, "🍪"),
        el("strong", {}, tr("noCookiesTitle")),
        el(
          "p",
          {},
          state.rawCookies.length > 0
            ? tr("noCookiesFilteredDesc")
            : tr("noCookiesEmptyDesc", { domain: state.targetDomain })
        ),
        el(
          "button",
          {
            type: "button",
            className: "btn btn-secondary btn-sm",
            onClick: () => openImportCookiesModal()
          },
          tr("importCookiesBtn")
        )
      )
    );
    return;
  }

  const locale = getLocale(currentLang());
  const cards = state.filteredCookies.map((c) => {
    const key = `${c.domain}|${c.path}|${c.name}`;
    const isExpanded = state.expandedCookies.has(key);
    const isAuth = isLikelyAuthCookie(c.name);
    const decodedInfo = isExpanded ? tryDecodeValue(c.value) : null;

    const head = el(
      "div",
      {
        className: "item-head",
        onClick: () => {
          if (state.expandedCookies.has(key)) state.expandedCookies.delete(key);
          else state.expandedCookies.add(key);
          renderCookieList();
        }
      },
      el(
        "div",
        { className: "item-main" },
        el(
          "div",
          { className: "item-title-row" },
          el("span", { className: "item-name", title: c.name }, c.name),
          isAuth ? el("span", { className: "tag tag-auth" }, "Auth") : null,
          c.httpOnly ? el("span", { className: "tag tag-http" }, "HttpOnly") : null,
          c.secure ? el("span", { className: "tag tag-sec" }, "Secure") : null,
          c.session || !c.expirationDate ? el("span", { className: "tag tag-sess" }, "Session") : null
        ),
        el("div", { className: "item-preview" }, c.value || tr("emptyValue"))
      ),
      el(
        "div",
        {
          className: "item-quick-actions",
          onClick: (e) => e.stopPropagation()
        },
        el(
          "button",
          {
            type: "button",
            className: "btn btn-ghost btn-xs",
            title: tr("copyValueTitle"),
            onClick: () => copyText(c.value, tr("toastCopiedName", { name: c.name }))
          },
          tr("copyBtn")
        ),
        el(
          "button",
          {
            type: "button",
            className: "btn btn-danger-ghost btn-xs",
            title: tr("deleteCookieTitle"),
            onClick: () => removeSingleCookie(c)
          },
          tr("deleteBtn")
        )
      )
    );

    if (!isExpanded) {
      return el("div", { className: "item-card" }, head);
    }

    const expiryText = c.expirationDate
      ? new Date(c.expirationDate * 1000).toLocaleString(locale)
      : tr("sessionExpiry");

    const details = el(
      "div",
      { className: "item-details" },
      el(
        "div",
        { className: "meta-grid" },
        el("div", { className: "meta-cell" }, el("span", {}, tr("metaDomain")), el("code", {}, c.domain)),
        el("div", { className: "meta-cell" }, el("span", {}, tr("metaPath")), el("code", {}, c.path || "/")),
        el("div", { className: "meta-cell" }, el("span", {}, tr("metaExpires")), el("code", {}, expiryText)),
        el("div", { className: "meta-cell" }, el("span", {}, tr("metaSameSite")), el("code", {}, c.sameSite || "unspecified"))
      ),
      el("div", { className: "value-box" }, c.value || tr("emptyValue")),
      decodedInfo && decodedInfo.kind !== "raw" && decodedInfo.kind !== "empty" && decodedInfo.kind !== "jwt"
        ? el(
            "div",
            {},
            el("span", { className: "field-hint" }, tr("decodedKindLabel", { kind: decodedInfo.kind })),
            el("div", { className: "value-box" }, decodedInfo.decoded)
          )
        : null,
      el(
        "div",
        { className: "item-detail-actions" },
        isJwt(c.value)
          ? el(
              "button",
              {
                type: "button",
                className: "btn btn-secondary btn-xs",
                onClick: () => openJwtInDecoder(c.value)
              },
              tr("decodeJwtBtn")
            )
          : null,
        el(
          "button",
          {
            type: "button",
            className: "btn btn-secondary btn-xs",
            onClick: () => openCookieEditorModal(c)
          },
          tr("editBtn")
        ),
        el(
          "button",
          {
            type: "button",
            className: "btn btn-ghost btn-xs",
            onClick: () => copyText(`${c.name}=${c.value}`, tr("toastCopiedKeyVal"))
          },
          tr("copyKeyValueBtn")
        )
      )
    );

    return el("div", { className: "item-card" }, head, details);
  });

  container.replaceChildren(...cards);
}

async function removeSingleCookie(cookie) {
  try {
    const url = buildCookieUrl(cookie.domain, cookie.path, cookie.secure);
    await chrome.cookies.remove({
      url,
      name: cookie.name,
      storeId: cookie.storeId
    });
    showToast(tr("toastCookieDeleted", { name: cookie.name }), "ok");
    await loadCookies();
  } catch (err) {
    showToast(tr("toastCookieDeleteErr", { error: err.message }), "err");
  }
}

async function clearDomainCookies() {
  if (!state.clearConfirmArmed) {
    state.clearConfirmArmed = true;
    $("btn-clear-domain-cookies").textContent = tr("clearDomainCookiesConfirm");
    clearTimeout(state.clearConfirmTimer);
    state.clearConfirmTimer = setTimeout(() => {
      state.clearConfirmArmed = false;
      $("btn-clear-domain-cookies").textContent = tr("clearDomainCookies");
    }, 3500);
    return;
  }

  state.clearConfirmArmed = false;
  $("btn-clear-domain-cookies").textContent = tr("clearDomainCookies");

  let deleted = 0;
  for (const c of state.filteredCookies) {
    try {
      await chrome.cookies.remove({
        url: buildCookieUrl(c.domain, c.path, c.secure),
        name: c.name,
        storeId: c.storeId
      });
      deleted++;
    } catch {
      // continue removing remaining cookies
    }
  }
  showToast(tr("toastCookiesCleared", { count: deleted, domain: state.targetDomain }), "ok");
  await loadCookies();
}

function getExportContext() {
  const domain = state.targetDomain || "site";
  const host = state.activeHost || domain;
  const url = state.activeTab?.url && !isRestrictedUrl(state.activeTab.url)
    ? state.activeTab.url
    : `https://${host}/`;
  return {
    domain,
    host,
    url,
    userAgent: navigator.userAgent,
    netscapeHeader: state.settings.netscapeHeader
  };
}

function exportCookiesDownload(forceSaveAs = false) {
  if (!state.filteredCookies.length) return;
  const formatId = state.selectedFormat;
  const meta = FORMAT_META[formatId] || FORMAT_META.netscape;
  const ctx = getExportContext();
  const content = formatCookiesByType(formatId, state.filteredCookies, ctx);

  const pathInfo = buildDownloadPath(state.settings, {
    domain: ctx.domain,
    host: ctx.host,
    format: formatId
  });

  const saveAs = forceSaveAs || Boolean(state.settings.alwaysSaveAs);
  const dataUrl = `data:${meta.mime};charset=utf-8,${encodeURIComponent(content)}`;

  chrome.downloads.download(
    {
      url: dataUrl,
      filename: saveAs ? pathInfo.filename : pathInfo.fullRelativePath,
      conflictAction: state.settings.conflictAction,
      saveAs
    },
    (downloadId) => {
      if (chrome.runtime.lastError) {
        showToast(tr("toastDownloadErr", { error: chrome.runtime.lastError.message }), "err");
        return;
      }
      if (downloadId) {
        showToast(
          saveAs
            ? tr("toastDownloadSaving", { filename: pathInfo.filename })
            : tr("toastDownloadSaved", { count: state.filteredCookies.length, path: pathInfo.displayPath }),
          "ok"
        );
      }
    }
  );
}

function copyExportedCookies() {
  if (!state.filteredCookies.length) return;
  const formatId = state.selectedFormat;
  const content = formatCookiesByType(formatId, state.filteredCookies, getExportContext());
  copyText(
    content,
    tr("toastCopiedCookies", {
      count: state.filteredCookies.length,
      format: FORMAT_META[formatId].shortLabel
    })
  );
}

/* ==========================================================================
   Cookie Editor & Importer Modals
   ========================================================================== */

function openCookieEditorModal(existing = null) {
  const isEdit = Boolean(existing);
  const defaultDomain = existing?.domain || state.targetDomain || "";
  const defaultExp = existing?.expirationDate
    ? Math.floor(existing.expirationDate)
    : Math.floor(Date.now() / 1000) + 86400 * 30;

  const nameInput = el("input", {
    type: "text",
    value: existing?.name || "",
    placeholder: tr("cookieNamePlaceholder"),
    required: "true"
  });
  const valueInput = el(
    "textarea",
    { className: "code-textarea", rows: "3", placeholder: tr("cookieValuePlaceholder") },
    existing?.value || ""
  );
  const domainInput = el("input", { type: "text", value: defaultDomain, placeholder: "example.com" });
  const pathInput = el("input", { type: "text", value: existing?.path || "/" });
  const expInput = el("input", {
    type: "number",
    value: existing?.session ? "" : String(defaultExp),
    placeholder: tr("cookieExpPlaceholder")
  });

  const secureCheck = el("input", {
    type: "checkbox",
    ...(existing ? (existing.secure ? { checked: "true" } : {}) : { checked: "true" })
  });
  const httpOnlyCheck = el("input", {
    type: "checkbox",
    ...(existing?.httpOnly ? { checked: "true" } : {})
  });

  const form = el(
    "form",
    {
      className: "modal-form",
      onSubmit: async (e) => {
        e.preventDefault();
        const name = nameInput.value.trim();
        const domain = domainInput.value.trim();
        if (!name || !domain) {
          showToast(tr("toastCookieRequired"), "warn");
          return;
        }
        const secure = secureCheck.checked;
        const path = pathInput.value.trim() || "/";
        const payload = {
          url: buildCookieUrl(domain, path, secure),
          name,
          value: valueInput.value,
          domain,
          path,
          secure,
          httpOnly: httpOnlyCheck.checked
        };
        const expNum = Number(expInput.value.trim());
        if (expInput.value.trim() && Number.isFinite(expNum) && expNum > 0) {
          payload.expirationDate = expNum;
        }

        try {
          if (isEdit && (existing.name !== name || existing.domain !== domain || existing.path !== path)) {
            await chrome.cookies.remove({
              url: buildCookieUrl(existing.domain, existing.path, existing.secure),
              name: existing.name,
              storeId: existing.storeId
            });
          }
          await chrome.cookies.set(payload);
          closeModal();
          showToast(
            isEdit ? tr("toastCookieUpdated", { name }) : tr("toastCookieAdded", { name }),
            "ok"
          );
          if (!state.targetDomain) await setTargetDomain(domain, false);
          else await loadCookies();
        } catch (err) {
          showToast(tr("toastCookieSaveErr", { error: err.message }), "err");
        }
      }
    },
    el("div", { className: "field-group" }, el("label", {}, tr("cookieNameLabel")), nameInput),
    el("div", { className: "field-group" }, el("label", {}, tr("cookieValueLabel")), valueInput),
    el(
      "div",
      { className: "two-col" },
      el("div", { className: "field-group" }, el("label", {}, tr("metaDomain")), domainInput),
      el("div", { className: "field-group" }, el("label", {}, tr("metaPath")), pathInput)
    ),
    el("div", { className: "field-group" }, el("label", {}, tr("cookieExpLabel")), expInput),
    el(
      "div",
      { className: "modal-checks" },
      el("label", {}, secureCheck, "Secure"),
      el("label", {}, httpOnlyCheck, "HttpOnly")
    ),
    el(
      "div",
      { className: "modal-actions" },
      el("button", { type: "button", className: "btn btn-ghost btn-sm", onClick: closeModal }, tr("cancelBtn")),
      el(
        "button",
        { type: "submit", className: "btn btn-primary btn-sm" },
        isEdit ? tr("saveChangesBtn") : tr("addCookieSubmit")
      )
    )
  );

  openModal(isEdit ? tr("cookieModalEdit", { name: existing.name }) : tr("cookieModalAdd"), form);
}

function openImportCookiesModal() {
  const textarea = el("textarea", {
    className: "code-textarea",
    rows: "7",
    placeholder: tr("importPlaceholder")
  });
  const fileInput = el("input", { type: "file", accept: ".txt,.json", className: "hidden" });
  const statusHint = el("small", { className: "field-hint" }, tr("importHint"));

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    textarea.value = await file.text();
  });

  const form = el(
    "form",
    {
      className: "modal-form",
      onSubmit: async (e) => {
        e.preventDefault();
        const fallbackUrl = state.activeTab?.url && !isRestrictedUrl(state.activeTab.url)
          ? state.activeTab.url
          : state.targetDomain
          ? `https://${state.targetDomain}/`
          : "";

        const parsed = parseImportedCookies(textarea.value, fallbackUrl);
        if (!parsed.cookies.length) {
          showToast(parsed.warnings[0] || tr("toastImportNoValid"), "warn");
          return;
        }

        let success = 0;
        let failed = 0;
        for (const c of parsed.cookies) {
          try {
            await chrome.cookies.set(c);
            success++;
          } catch {
            failed++;
          }
        }
        closeModal();
        showToast(
          failed > 0
            ? tr("toastImportPartial", { success, failed })
            : tr("toastImportSuccess", { success, format: parsed.format.toUpperCase() }),
          failed > 0 ? "warn" : "ok"
        );
        if (!state.targetDomain && parsed.cookies[0]?.domain) {
          await setTargetDomain(parsed.cookies[0].domain, true);
        } else {
          await loadCookies();
        }
      }
    },
    el(
      "div",
      { className: "card-row-between" },
      statusHint,
      el(
        "button",
        { type: "button", className: "btn btn-secondary btn-xs", onClick: () => fileInput.click() },
        tr("chooseFileBtn")
      )
    ),
    fileInput,
    textarea,
    el(
      "div",
      { className: "modal-actions" },
      el("button", { type: "button", className: "btn btn-ghost btn-sm", onClick: closeModal }, tr("cancelBtn")),
      el("button", { type: "submit", className: "btn btn-primary btn-sm" }, tr("importSubmitBtn"))
    )
  );

  openModal(tr("importModalTitle"), form);
}

/* ==========================================================================
   Storage & Page Tools
   ========================================================================== */

function canScriptActiveTab() {
  return Boolean(state.activeTab?.id) && !isRestrictedUrl(state.activeTab?.url);
}

function updateStorageBadge() {
  const total =
    (state.storageEntries.localStorage?.length || 0) +
    (state.storageEntries.sessionStorage?.length || 0);
  const badge = $("badge-storage-count");
  if (badge) badge.textContent = String(total);
}

async function loadPageStorage() {
  state.storageLoading = true;
  state.storageError = "";
  renderStorageList();

  if (!canScriptActiveTab()) {
    state.storageLoading = false;
    state.storageEntries = { localStorage: [], sessionStorage: [] };
    updateStorageBadge();
    renderStorageList();
    refreshJwtDetection();
    return;
  }

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: state.activeTab.id },
      func: () => {
        const readStore = (store) => {
          const out = [];
          try {
            for (let i = 0; i < store.length; i++) {
              const k = store.key(i);
              out.push({ key: k, value: store.getItem(k) ?? "" });
            }
          } catch (e) {
            return { error: e.message, items: [] };
          }
          out.sort((a, b) => a.key.localeCompare(b.key));
          return { error: "", items: out };
        };
        return {
          localStorage: readStore(window.localStorage),
          sessionStorage: readStore(window.sessionStorage)
        };
      }
    });

    const data = results?.[0]?.result;
    state.storageLoading = false;
    state.storageEntries = {
      localStorage: data?.localStorage?.items || [],
      sessionStorage: data?.sessionStorage?.items || []
    };
    const activeErr = data?.[state.storageType]?.error;
    if (activeErr) state.storageError = activeErr;
    updateStorageBadge();
    renderStorageList();
    refreshJwtDetection();
  } catch (err) {
    state.storageLoading = false;
    state.storageError = err.message || tr("errStorageReadFallback");
    state.storageEntries = { localStorage: [], sessionStorage: [] };
    updateStorageBadge();
    renderStorageList();
  }
}

async function mutatePageStorage(action, key = "", value = "") {
  if (!canScriptActiveTab()) {
    showToast(tr("toastStorageRestricted"), "warn");
    return false;
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId: state.activeTab.id },
      args: [state.storageType, action, key, value],
      func: (storeType, act, k, v) => {
        const store = storeType === "sessionStorage" ? window.sessionStorage : window.localStorage;
        if (act === "set") store.setItem(k, v);
        else if (act === "remove") store.removeItem(k);
        else if (act === "clear") store.clear();
      }
    });
    await loadPageStorage();
    return true;
  } catch (err) {
    showToast(tr("toastStorageUpdateErr", { type: state.storageType, error: err.message }), "err");
    return false;
  }
}

function renderStorageList() {
  const container = $("storage-list-container");

  if (state.storageLoading) {
    container.replaceChildren(
      el("div", { className: "skeleton-list" }, el("div", { className: "skeleton-card" }), el("div", { className: "skeleton-card" }))
    );
    return;
  }

  if (!canScriptActiveTab()) {
    container.replaceChildren(
      el(
        "div",
        { className: "state-box" },
        el("div", { className: "state-icon" }, "🛡️"),
        el("strong", {}, tr("restrictedTitle")),
        el("p", {}, tr("restrictedDesc"))
      )
    );
    return;
  }

  if (state.storageError) {
    container.replaceChildren(
      el(
        "div",
        { className: "state-box error" },
        el("div", { className: "state-icon" }, "⚠️"),
        el("strong", {}, tr("storageReadError")),
        el("p", {}, state.storageError),
        el("button", { type: "button", className: "btn btn-secondary btn-sm", onClick: loadPageStorage }, tr("retryBtn"))
      )
    );
    return;
  }

  const allItems = state.storageEntries[state.storageType] || [];
  const q = state.storageSearch.trim().toLowerCase();
  const items = q
    ? allItems.filter((it) => `${it.key}\t${it.value}`.toLowerCase().includes(q))
    : allItems;

  if (!items.length) {
    container.replaceChildren(
      el(
        "div",
        { className: "state-box" },
        el("div", { className: "state-icon" }, "📦"),
        el("strong", {}, tr("storageEmptyTitle", { type: state.storageType })),
        el("p", {}, q ? tr("storageEmptySearch") : tr("storageEmptyNone"))
      )
    );
    return;
  }

  const cards = items.map((it) => {
    const idKey = `${state.storageType}|${it.key}`;
    const isExpanded = state.expandedStorage.has(idKey);
    const decodedInfo = isExpanded ? tryDecodeValue(it.value) : null;

    const head = el(
      "div",
      {
        className: "item-head",
        onClick: () => {
          if (state.expandedStorage.has(idKey)) state.expandedStorage.delete(idKey);
          else state.expandedStorage.add(idKey);
          renderStorageList();
        }
      },
      el(
        "div",
        { className: "item-main" },
        el("div", { className: "item-title-row" }, el("span", { className: "item-name", title: it.key }, it.key)),
        el("div", { className: "item-preview" }, it.value || tr("emptyValue"))
      ),
      el(
        "div",
        { className: "item-quick-actions", onClick: (e) => e.stopPropagation() },
        el(
          "button",
          {
            type: "button",
            className: "btn btn-ghost btn-xs",
            onClick: () => copyText(it.value, tr("toastCopiedName", { name: it.key }))
          },
          tr("copyBtn")
        ),
        el(
          "button",
          {
            type: "button",
            className: "btn btn-danger-ghost btn-xs",
            onClick: async () => {
              if (await mutatePageStorage("remove", it.key)) {
                showToast(tr("toastStorageRemoved", { key: it.key }), "ok");
              }
            }
          },
          tr("deleteBtn")
        )
      )
    );

    if (!isExpanded) return el("div", { className: "item-card" }, head);

    return el(
      "div",
      { className: "item-card" },
      head,
      el(
        "div",
        { className: "item-details" },
        el("div", { className: "value-box" }, it.value || tr("emptyValue")),
        decodedInfo && decodedInfo.kind !== "raw" && decodedInfo.kind !== "empty" && decodedInfo.kind !== "jwt"
          ? el(
              "div",
              {},
              el("span", { className: "field-hint" }, tr("formattedKindLabel", { kind: decodedInfo.kind })),
              el("div", { className: "value-box" }, decodedInfo.decoded)
            )
          : null,
        el(
          "div",
          { className: "item-detail-actions" },
          isJwt(it.value)
            ? el(
                "button",
                {
                  type: "button",
                  className: "btn btn-secondary btn-xs",
                  onClick: () => openJwtInDecoder(it.value)
                },
                tr("decodeJwtBtn")
              )
            : null,
          el(
            "button",
            {
              type: "button",
              className: "btn btn-secondary btn-xs",
              onClick: () => openStorageEditorModal(it)
            },
            tr("editBtn")
          )
        )
      )
    );
  });

  container.replaceChildren(...cards);
}

function openStorageEditorModal(existing = null) {
  const isEdit = Boolean(existing);
  const keyInput = el("input", {
    type: "text",
    value: existing?.key || "",
    placeholder: tr("storageKeyPlaceholder")
  });
  const valInput = el(
    "textarea",
    { className: "code-textarea", rows: "5", placeholder: tr("storageValPlaceholder") },
    existing?.value || ""
  );

  const form = el(
    "form",
    {
      className: "modal-form",
      onSubmit: async (e) => {
        e.preventDefault();
        const k = keyInput.value.trim();
        if (!k) {
          showToast(tr("toastStorageKeyRequired"), "warn");
          return;
        }
        if (isEdit && existing.key !== k) {
          await mutatePageStorage("remove", existing.key);
        }
        const ok = await mutatePageStorage("set", k, valInput.value);
        if (ok) {
          closeModal();
          showToast(
            isEdit ? tr("toastStorageUpdated", { key: k }) : tr("toastStorageAdded", { key: k }),
            "ok"
          );
        }
      }
    },
    el("div", { className: "field-group" }, el("label", {}, tr("storageKeyLabel", { type: state.storageType })), keyInput),
    el("div", { className: "field-group" }, el("label", {}, tr("cookieValueLabel")), valInput),
    el(
      "div",
      { className: "modal-actions" },
      el("button", { type: "button", className: "btn btn-ghost btn-sm", onClick: closeModal }, tr("cancelBtn")),
      el("button", { type: "submit", className: "btn btn-primary btn-sm" }, tr("saveBtn"))
    )
  );

  openModal(
    isEdit
      ? tr("storageModalEdit", { type: state.storageType })
      : tr("storageModalAdd", { type: state.storageType }),
    form
  );
}

function exportStorageJson() {
  const items = state.storageEntries[state.storageType] || [];
  if (!items.length) {
    showToast(tr("toastStorageEmpty", { type: state.storageType }), "warn");
    return;
  }
  const obj = {};
  for (const it of items) obj[it.key] = it.value;
  const content = JSON.stringify(obj, null, 2);
  const host = state.activeHost || state.targetDomain || "site";
  const pathInfo = buildDownloadPath(
    {
      ...state.settings,
      filenameTemplate: `{host}_${state.storageType}_{date}.json`
    },
    { domain: host, host, format: "json" }
  );

  const dataUrl = `data:application/json;charset=utf-8,${encodeURIComponent(content)}`;
  chrome.downloads.download(
    {
      url: dataUrl,
      filename: state.settings.alwaysSaveAs ? pathInfo.filename : pathInfo.fullRelativePath,
      conflictAction: state.settings.conflictAction,
      saveAs: Boolean(state.settings.alwaysSaveAs)
    },
    (id) => {
      if (chrome.runtime.lastError) {
        showToast(tr("toastDownloadErr", { error: chrome.runtime.lastError.message }), "err");
      } else if (id) {
        showToast(tr("toastStorageExported", { count: items.length, path: pathInfo.displayPath }), "ok");
      }
    }
  );
}

/* ==========================================================================
   JWT Detection & Decoder
   ========================================================================== */

function refreshJwtDetection() {
  const found = [];
  const seenTokens = new Set();

  const pushIfJwt = (source, label, val) => {
    if (typeof val !== "string") return;
    const cleaned = val.trim().replace(/^Bearer\s+/i, "");
    if (!isJwt(cleaned) || seenTokens.has(cleaned)) return;
    seenTokens.add(cleaned);
    found.push({ source, label, token: cleaned });
  };

  for (const c of state.rawCookies) pushIfJwt("Cookie", c.name, c.value);
  for (const it of state.storageEntries.localStorage) pushIfJwt("localStorage", it.key, it.value);
  for (const it of state.storageEntries.sessionStorage) pushIfJwt("sessionStorage", it.key, it.value);

  state.detectedJwts = found;
  const badge = $("badge-jwt-count");
  badge.textContent = String(found.length);
  badge.classList.toggle("hidden", found.length === 0);

  renderDetectedJwts();
}

function renderDetectedJwts() {
  const container = $("detected-jwt-list");
  if (!state.detectedJwts.length) {
    container.replaceChildren(el("span", { className: "field-hint" }, tr("noJwtDetected")));
    return;
  }

  container.replaceChildren(
    ...state.detectedJwts.map((item) =>
      el(
        "button",
        {
          type: "button",
          className: "jwt-chip",
          onClick: () => {
            $("jwt-input").value = item.token;
            renderJwtOutput(item.token);
          }
        },
        el("span", { className: "tag tag-auth" }, item.source),
        el("span", {}, item.label)
      )
    )
  );
}

function openJwtInDecoder(token) {
  $("jwt-input").value = token.trim().replace(/^Bearer\s+/i, "");
  renderJwtOutput($("jwt-input").value);
  switchTab("site-data");
  switchSiteSubTab("jwt");
}

function renderJwtOutput(rawToken) {
  const container = $("jwt-output");
  const trimmed = (rawToken || "").trim();
  if (!trimmed) {
    container.replaceChildren(
      el(
        "div",
        { className: "state-box" },
        el("div", { className: "state-icon" }, "🔑"),
        el("strong", {}, tr("jwtReadyTitle")),
        el("p", {}, tr("jwtReadyDesc"))
      )
    );
    return;
  }

  const res = decodeJwt(trimmed);
  if (!res.valid) {
    const errMessage =
      res.errorCode === "invalid_format"
        ? tr("jwtInvalidFormat")
        : tr("jwtDecodeFailed", { error: res.errorDetail || res.error });
    container.replaceChildren(
      el(
        "div",
        { className: "state-box error" },
        el("div", { className: "state-icon" }, "⚠️"),
        el("strong", {}, tr("jwtInvalidTitle")),
        el("p", {}, errMessage)
      )
    );
    return;
  }

  let expText = tr("jwtNoExp");
  if (res.expStatus === "valid" && typeof res.expDiffMs === "number") {
    expText = tr("jwtValid", { duration: formatDurationLocalized(res.expDiffMs) });
  } else if (res.expStatus === "expired" && typeof res.expDiffMs === "number") {
    expText = tr("jwtExpired", { duration: formatDurationLocalized(res.expDiffMs) });
  } else if (res.expStatus === "not-yet-valid") {
    expText = tr("jwtNotYetValid");
  }

  const headerJson = JSON.stringify(res.header, null, 2);
  const payloadJson = JSON.stringify(res.payload, null, 2);
  const locale = getLocale(currentLang());

  container.replaceChildren(
    el(
      "div",
      { className: `jwt-status-banner ${res.expStatus}` },
      el("span", {}, expText),
      res.expiresAt ? el("span", {}, res.expiresAt.toLocaleString(locale)) : null
    ),
    el(
      "div",
      { className: "card" },
      el(
        "div",
        { className: "card-row-between" },
        el("span", { className: "section-title" }, tr("jwtHeader")),
        el(
          "button",
          { type: "button", className: "btn btn-ghost btn-xs", onClick: () => copyText(headerJson, tr("toastJwtHeaderCopied")) },
          tr("copyBtn")
        )
      ),
      el("pre", { className: "json-pre" }, headerJson)
    ),
    el(
      "div",
      { className: "card" },
      el(
        "div",
        { className: "card-row-between" },
        el("span", { className: "section-title" }, tr("jwtPayload")),
        el(
          "button",
          { type: "button", className: "btn btn-ghost btn-xs", onClick: () => copyText(payloadJson, tr("toastJwtPayloadCopied")) },
          tr("copyBtn")
        )
      ),
      el("pre", { className: "json-pre" }, payloadJson)
    )
  );
}

/* ==========================================================================
   MCP & DevTools Full Control
   ========================================================================== */

async function sendBgMessage(payload) {
  return chrome.runtime.sendMessage(payload);
}

function renderMcpStatus(status) {
  if (!status) return;
  state.mcpStatus = status;

  const activeTabId = state.activeTab?.id;
  const attachedInfo = (status.attachedTabs || []).find((t) => t.tabId === activeTabId);
  const isDevToolsOn = Boolean(attachedInfo);

  const powerBtn = $("btn-power-devtools");
  const powerLabel = $("power-devtools-label");
  if (powerBtn && powerLabel) {
    powerBtn.classList.toggle("active", isDevToolsOn);
    powerLabel.textContent = isDevToolsOn ? tr("devtoolsActiveBtn") : tr("devtoolsEnableBtn");
  }

  const wsStatus = status.mcpEnabled ? status.wsStatus || "disconnected" : "disabled";
  const statusLabelMap = {
    connected: tr("mcpOnline"),
    connecting: tr("mcpConnecting"),
    disconnected: tr("mcpOffline"),
    error: tr("mcpError"),
    disabled: tr("mcpDisabled")
  };

  const mcpPill = $("btn-power-mcp");
  const mcpLabel = $("power-mcp-label");
  const navDot = $("badge-mcp-dot");
  if (mcpPill && mcpLabel) {
    mcpPill.className = `mcp-status-pill ${wsStatus}`;
    mcpLabel.textContent = statusLabelMap[wsStatus] || tr("mcpOffline");
  }
  if (navDot) {
    navDot.className = `nav-status-dot ${wsStatus}`;
  }

  const connBadge = $("mcp-conn-badge");
  if (connBadge) {
    connBadge.textContent = statusLabelMap[wsStatus] || wsStatus;
  }

  const totalNet = (status.attachedTabs || []).reduce((acc, t) => acc + (t.networkCount || 0), 0);
  const totalCon = (status.attachedTabs || []).reduce((acc, t) => acc + (t.consoleCount || 0), 0);
  if ($("mcp-stat-cmds")) $("mcp-stat-cmds").textContent = String(status.commandsExecuted || 0);
  if ($("mcp-stat-net")) $("mcp-stat-net").textContent = String(totalNet);
  if ($("mcp-stat-con")) $("mcp-stat-con").textContent = String(totalCon);

  const panelToggleBtn = $("btn-mcp-toggle-devtools");
  if (panelToggleBtn) {
    panelToggleBtn.textContent = isDevToolsOn ? tr("mcpDisableTabBtn") : tr("mcpEnableTabBtn");
    panelToggleBtn.className = isDevToolsOn ? "btn btn-danger-ghost" : "btn btn-primary";
  }

  const serverPowerBtn = $("btn-mcp-server-power");
  if (serverPowerBtn) {
    const isConnected = wsStatus === "connected";
    serverPowerBtn.textContent = isConnected ? tr("stopServerBtn") : tr("startServerBtn");
    serverPowerBtn.className = isConnected ? "btn btn-danger-ghost" : "btn btn-secondary";
  }

  if (wsStatus === "connected") {
    $("mcp-native-install-box")?.classList.add("hidden");
  }

  const errBanner = $("mcp-error-banner");
  if (errBanner) {
    if (status.wsError && status.mcpEnabled && wsStatus !== "connected") {
      errBanner.textContent = status.wsError;
      errBanner.classList.remove("hidden");
    } else {
      errBanner.classList.add("hidden");
    }
  }

  const logList = $("mcp-activity-list");
  if (logList) {
    const logs = status.activityLogs || [];
    const locale = getLocale(currentLang());
    if (!logs.length) {
      logList.replaceChildren(el("div", { className: "mcp-activity-empty" }, tr("mcpActivityEmpty")));
    } else {
      logList.replaceChildren(
        ...logs.map((item) => {
          const timeStr = new Date(item.time).toLocaleTimeString(locale, { hour12: false });
          return el(
            "div",
            { className: `mcp-activity-item ${item.status}` },
            el("span", { className: "act-name" }, item.action),
            el("span", { className: "act-detail", title: item.detail }, item.detail || item.status),
            el("span", { style: "color:var(--text-muted);font-size:10px" }, timeStr)
          );
        })
      );
    }
  }
}

function populateMcpForm() {
  const s = state.settings;
  if ($("mcp-enabled")) $("mcp-enabled").checked = Boolean(s.mcpEnabled);
  if ($("mcp-auto-attach")) $("mcp-auto-attach").checked = Boolean(s.mcpAutoAttachDebugger);
  if ($("mcp-bridge-url")) $("mcp-bridge-url").value = s.mcpBridgeUrl || "ws://127.0.0.1:17389";
  if ($("mcp-token")) $("mcp-token").value = s.mcpToken || "";
  if ($("mcp-allow-debugger")) $("mcp-allow-debugger").checked = s.mcpAllowDebugger !== false;
  if ($("mcp-allow-eval")) $("mcp-allow-eval").checked = s.mcpAllowJsEval !== false;
  if ($("mcp-allow-cookies")) $("mcp-allow-cookies").checked = s.mcpAllowCookiesWrite !== false;
  if ($("mcp-readonly")) $("mcp-readonly").checked = Boolean(s.mcpReadOnly);
}

async function persistMcpSettingsFromForm() {
  state.settings = await saveSettings({
    mcpEnabled: $("mcp-enabled").checked,
    mcpAutoAttachDebugger: $("mcp-auto-attach").checked,
    mcpBridgeUrl: $("mcp-bridge-url").value,
    mcpToken: $("mcp-token").value,
    mcpAllowDebugger: $("mcp-allow-debugger").checked,
    mcpAllowJsEval: $("mcp-allow-eval").checked,
    mcpAllowCookiesWrite: $("mcp-allow-cookies").checked,
    mcpReadOnly: $("mcp-readonly").checked
  });
  populateMcpForm();
}

async function toggleDevToolsOnActiveTab() {
  if (!state.activeTab?.id) {
    showToast(tr("toastNoOpenTab"), "warn");
    return;
  }
  try {
    const res = await sendBgMessage({
      type: "TOGGLE_DEBUGGER",
      tabId: state.activeTab.id
    });
    if (!res?.ok) throw new Error(res?.error || tr("errUnknown"));
    renderMcpStatus(res.status);
    showToast(res.result?.attached ? tr("toastDevtoolsOn") : tr("toastDevtoolsOff"), "ok");
  } catch (err) {
    showToast(err.message, "err");
  }
}

async function toggleBridgeServerPower() {
  const isConnected = state.mcpStatus?.wsStatus === "connected";
  const btn = $("btn-mcp-server-power");
  if (btn) btn.disabled = true;

  try {
    await persistMcpSettingsFromForm();
    const res = await sendBgMessage({
      type: isConnected ? "STOP_BRIDGE" : "START_BRIDGE"
    });
    if (res?.status) renderMcpStatus(res.status);

    if (!res?.ok) {
      if (res?.needsInstall) {
        const extId = res.extensionId || chrome.runtime?.id || "<EXTENSION_ID>";
        const cmd = `node mcp-server/install-native-host.js ${extId}`;
        if ($("mcp-native-install-cmd")) $("mcp-native-install-cmd").textContent = cmd;
        $("mcp-native-install-box")?.classList.remove("hidden");
        showToast(tr("toastNativeHostRequired"), "warn");
      } else {
        showToast(res?.error || tr("toastOperationFailed"), "err");
      }
      return;
    }

    $("mcp-native-install-box")?.classList.add("hidden");
    showToast(isConnected ? tr("toastBridgeStopped") : tr("toastBridgeStarted"), "ok");
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function refreshMcpStatus() {
  try {
    const res = await sendBgMessage({ type: "GET_STATUS" });
    if (res?.ok && res.status) renderMcpStatus(res.status);
  } catch {
    // ignore if background not ready
  }
}

function buildMcpClientConfigJson() {
  const port = (() => {
    try {
      return new URL(state.settings.mcpBridgeUrl || "ws://127.0.0.1:17389").port || "17389";
    } catch {
      return "17389";
    }
  })();
  const cfg = {
    mcpServers: {
      "chrome-devkit": {
        command: "node",
        args: ["<PATH_TO_REPO>/mcp-server/index.js"],
        env: {
          CHROME_DEVKIT_PORT: String(port),
          CHROME_DEVKIT_TOKEN: state.settings.mcpToken || ""
        }
      }
    }
  };
  return JSON.stringify(cfg, null, 2);
}

/* ==========================================================================
   Event Wiring & Initialization
   ========================================================================== */

function bindEvents() {
  // Primary 3 Navigation tabs
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Unified Site Data sub-tabs (Cookies / Storage / JWT)
  document.querySelectorAll(".sub-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchSiteSubTab(btn.dataset.subtab));
  });

  // Quick Power Bar (DevTools + MCP)
  $("btn-power-devtools").addEventListener("click", toggleDevToolsOnActiveTab);
  $("btn-power-mcp").addEventListener("click", () => switchTab("mcp"));

  // MCP Panel events
  $("btn-mcp-toggle-devtools").addEventListener("click", toggleDevToolsOnActiveTab);
  $("btn-mcp-server-power").addEventListener("click", toggleBridgeServerPower);
  $("btn-copy-native-install").addEventListener("click", () => {
    const cmd = $("mcp-native-install-cmd")?.textContent || "";
    copyText(cmd, tr("toastNativeCmdCopied"));
  });
  $("btn-mcp-reconnect").addEventListener("click", async () => {
    await persistMcpSettingsFromForm();
    const res = await sendBgMessage({ type: "RECONNECT_BRIDGE" });
    if (res?.ok) {
      renderMcpStatus(res.status);
      showToast(tr("toastBridgeReconnecting"), "ok");
    }
  });
  $("btn-mcp-clear-logs").addEventListener("click", async () => {
    const res = await sendBgMessage({ type: "CLEAR_LOGS", tabId: state.activeTab?.id });
    if (res?.ok) {
      renderMcpStatus(res.status);
      showToast(tr("toastLogsCleared"), "ok");
    }
  });

  [
    "mcp-enabled",
    "mcp-auto-attach",
    "mcp-allow-debugger",
    "mcp-allow-eval",
    "mcp-allow-cookies",
    "mcp-readonly"
  ].forEach((id) => {
    $(id).addEventListener("change", persistMcpSettingsFromForm);
  });

  ["mcp-bridge-url", "mcp-token"].forEach((id) => {
    $(id).addEventListener("change", persistMcpSettingsFromForm);
  });

  $("btn-mcp-toggle-token").addEventListener("click", () => {
    const input = $("mcp-token");
    const isHidden = input.type === "password";
    input.type = isHidden ? "text" : "password";
    $("btn-mcp-toggle-token").textContent = isHidden ? tr("hideBtn") : tr("showBtn");
  });

  $("btn-mcp-regen-token").addEventListener("click", async () => {
    const nextToken = generateMcpToken();
    $("mcp-token").value = nextToken;
    await persistMcpSettingsFromForm();
    showToast(tr("toastTokenRegenerated"), "ok");
  });

  $("btn-mcp-copy-token").addEventListener("click", () => {
    copyText(state.settings.mcpToken || "", tr("toastTokenCopied"));
  });

  $("btn-copy-mcp-json").addEventListener("click", () => {
    copyText(buildMcpClientConfigJson(), tr("toastMcpJsonCopied"));
  });

  $("btn-copy-bridge-cmd").addEventListener("click", () => {
    const port = (() => {
      try {
        return new URL(state.settings.mcpBridgeUrl || "ws://127.0.0.1:17389").port || "17389";
      } catch {
        return "17389";
      }
    })();
    const token = state.settings.mcpToken || "";
    const cmd = token
      ? `node mcp-server/bridge.js --port ${port} --token ${token}`
      : `node mcp-server/bridge.js --port ${port}`;
    copyText(cmd, tr("toastBridgeCmdCopied"));
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "MCP_STATUS_UPDATE" && message.status) {
      renderMcpStatus(message.status);
    }
  });

  // Header actions
  $("btn-pin-domain").addEventListener("click", async () => {
    const dom = state.targetDomain?.toLowerCase();
    if (!dom) {
      showToast(tr("toastNoDomainPin"), "warn");
      return;
    }
    const current = state.settings.pinnedDomains || [];
    const exists = current.includes(dom);
    const nextPins = exists ? current.filter((d) => d !== dom) : [dom, ...current];
    state.settings = await saveSettings({ pinnedDomains: nextPins });
    syncDomainBar();
    showToast(
      exists ? tr("toastDomainUnpinned", { domain: dom }) : tr("toastDomainPinned", { domain: dom }),
      "ok"
    );
  });

  $("btn-cycle-theme").addEventListener("click", async () => {
    const order = ["midnight", "aurora", "light"];
    const next = order[(order.indexOf(state.settings.theme) + 1) % order.length];
    state.settings = await saveSettings({ theme: next });
    applyTheme(next);
    showToast(tr("toastThemeChanged", { theme: next }), "info");
  });

  $("btn-refresh").addEventListener("click", async () => {
    await detectActiveTab();
    await Promise.all([loadCookies(), loadPageStorage()]);
    showToast(tr("toastRefreshed"), "ok");
  });

  // Domain bar
  $("domain-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      setTargetDomain($("domain-input").value, state.useRootScope);
    }
  });

  $("btn-use-active-tab").addEventListener("click", async () => {
    await detectActiveTab();
    await Promise.all([loadCookies(), loadPageStorage(), refreshMcpStatus()]);
  });

  $("btn-toggle-scope").addEventListener("click", () => {
    const nextRoot = !state.useRootScope;
    const base = state.activeHost || state.targetDomain;
    if (!base) return;
    setTargetDomain(base, nextRoot);
  });

  // Cookies sub-panel actions
  document.querySelectorAll("#export-format-pills .fmt-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedFormat = btn.dataset.format;
      syncFormatPills();
      updatePathPreviews();
    });
  });

  $("btn-goto-settings").addEventListener("click", () => switchTab("settings"));
  $("btn-export-primary").addEventListener("click", () => exportCookiesDownload(false));
  $("btn-export-save-as").addEventListener("click", () => exportCookiesDownload(true));
  $("btn-copy-cookies").addEventListener("click", copyExportedCookies);
  $("btn-import-cookies").addEventListener("click", openImportCookiesModal);
  $("btn-add-cookie").addEventListener("click", () => openCookieEditorModal(null));
  $("btn-clear-domain-cookies").addEventListener("click", clearDomainCookies);

  $("cookie-search").addEventListener("input", (e) => {
    state.cookieSearch = e.target.value;
    applyCookieFilters();
  });

  document.querySelectorAll(".filter-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.cookieFilter = btn.dataset.filter;
      document.querySelectorAll(".filter-chip").forEach((b) => b.classList.toggle("active", b === btn));
      applyCookieFilters();
    });
  });

  // Quick Site Actions (unified inside Site Data tab)
  $("btn-copy-clean-url").addEventListener("click", () => {
    if (!state.activeTab?.url || isRestrictedUrl(state.activeTab.url)) {
      showToast(tr("toastNoHttpTab"), "warn");
      return;
    }
    const { url, removed } = cleanTrackingParams(state.activeTab.url);
    copyText(
      url,
      removed > 0 ? tr("toastCleanUrlRemoved", { count: removed }) : tr("toastCleanUrlSame")
    );
  });

  $("btn-copy-curl").addEventListener("click", () => {
    const ctx = getExportContext();
    const cmd = formatCookiesByType("curl", state.filteredCookies, ctx);
    copyText(cmd, tr("toastCurlCopied"));
  });

  $("btn-copy-ua").addEventListener("click", () => {
    copyText(navigator.userAgent, tr("toastUaCopied"));
  });

  $("btn-clear-site-data").addEventListener("click", () => {
    if (!state.targetDomain) {
      showToast(tr("toastNoTargetDomain"), "warn");
      return;
    }
    const confirmBox = el(
      "div",
      { className: "modal-form" },
      el(
        "p",
        { style: "margin:0;color:var(--text-secondary)" },
        tr("clearSiteConfirmDesc", { domain: state.targetDomain })
      ),
      el(
        "div",
        { className: "modal-actions" },
        el("button", { type: "button", className: "btn btn-ghost btn-sm", onClick: closeModal }, tr("cancelBtn")),
        el(
          "button",
          {
            type: "button",
            className: "btn btn-danger-ghost btn-sm",
            onClick: async () => {
              let count = 0;
              for (const c of state.rawCookies) {
                try {
                  await chrome.cookies.remove({
                    url: buildCookieUrl(c.domain, c.path, c.secure),
                    name: c.name,
                    storeId: c.storeId
                  });
                  count++;
                } catch {
                  // ignore individual failure
                }
              }
              if (canScriptActiveTab()) {
                await chrome.scripting.executeScript({
                  target: { tabId: state.activeTab.id },
                  func: () => {
                    try { window.localStorage.clear(); } catch {}
                    try { window.sessionStorage.clear(); } catch {}
                  }
                });
              }
              closeModal();
              await Promise.all([loadCookies(), loadPageStorage()]);
              showToast(tr("toastSiteDataCleared", { count }), "ok");
            }
          },
          tr("clearSiteConfirmBtn")
        )
      )
    );
    openModal(tr("clearSiteConfirmTitle"), confirmBox);
  });

  // Storage sub-panel
  document.querySelectorAll(".seg-btn[data-storage]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.storageType = btn.dataset.storage;
      document.querySelectorAll(".seg-btn[data-storage]").forEach((b) => b.classList.toggle("active", b === btn));
      renderStorageList();
    });
  });

  $("storage-search").addEventListener("input", (e) => {
    state.storageSearch = e.target.value;
    renderStorageList();
  });

  $("btn-export-storage").addEventListener("click", exportStorageJson);
  $("btn-add-storage").addEventListener("click", () => openStorageEditorModal(null));
  $("btn-clear-storage").addEventListener("click", async () => {
    const items = state.storageEntries[state.storageType] || [];
    if (!items.length) {
      showToast(tr("toastStorageEmpty", { type: state.storageType }), "warn");
      return;
    }
    if (await mutatePageStorage("clear")) {
      showToast(tr("toastStorageCleared", { type: state.storageType }), "ok");
    }
  });

  // JWT sub-panel
  $("btn-rescan-jwt").addEventListener("click", async () => {
    await Promise.all([loadCookies(), loadPageStorage()]);
    showToast(tr("toastJwtScanned", { count: state.detectedJwts.length }), "ok");
  });

  $("jwt-input").addEventListener("input", (e) => renderJwtOutput(e.target.value));
  $("btn-clear-jwt").addEventListener("click", () => {
    $("jwt-input").value = "";
    renderJwtOutput("");
  });
  $("btn-paste-jwt").addEventListener("click", async () => {
    try {
      const text = await navigator.clipboard.readText();
      $("jwt-input").value = text;
      renderJwtOutput(text);
    } catch {
      showToast(tr("toastClipboardBlocked"), "warn");
    }
  });

  // Configurations form
  const settingInputs = [
    "set-language",
    "set-subfolder",
    "set-template",
    "set-default-format",
    "set-conflict",
    "set-always-save-as",
    "set-auto-root",
    "set-include-subdomains",
    "set-include-session",
    "set-include-expired",
    "set-netscape-header"
  ];
  for (const id of settingInputs) {
    const node = $(id);
    if (!node) continue;
    node.addEventListener("input", updatePathPreviews);
    node.addEventListener("change", persistSettingsFromForm);
  }

  document.querySelectorAll("[data-target='set-subfolder'] .token-chip").forEach((chip) => {
    chip.addEventListener("click", async () => {
      $("set-subfolder").value = chip.dataset.value;
      await persistSettingsFromForm();
      showToast(tr("toastSubfolderUpdated"), "ok");
    });
  });

  document.querySelectorAll("#template-token-chips .token-chip").forEach((chip) => {
    chip.addEventListener("click", async () => {
      const input = $("set-template");
      const token = chip.dataset.insert;
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? input.value.length;
      input.value = input.value.slice(0, start) + token + input.value.slice(end);
      input.focus();
      await persistSettingsFromForm();
    });
  });

  document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const choice = btn.dataset.themeChoice;
      state.settings = await saveSettings({ theme: choice });
      applyTheme(choice);
      showToast(tr("toastThemeChanged", { theme: choice }), "ok");
    });
  });

  $("btn-reset-settings").addEventListener("click", async () => {
    state.settings = await resetSettings();
    state.selectedFormat = state.settings.defaultFormat;
    populateSettingsForm();
    populateMcpForm();
    syncFormatPills();
    refreshAllLocalizedViews();
    applyCookieFilters();
    refreshMcpStatus();
    showToast(tr("toastSettingsReset"), "ok");
  });

  // Modal close events
  $("modal-close").addEventListener("click", closeModal);
  $("modal-backdrop").addEventListener("click", (e) => {
    if (e.target === $("modal-backdrop")) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("modal-backdrop").classList.contains("hidden")) {
      closeModal();
    }
  });
}

async function init() {
  state.settings = await loadSettings();
  state.selectedFormat = state.settings.defaultFormat;

  applyTranslations();
  populateSettingsForm();
  populateMcpForm();
  syncFormatPills();
  bindEvents();

  const hash = window.location.hash;
  if (hash === "#settings" || hash === "#configurations") {
    switchTab("settings");
  } else if (hash === "#mcp") {
    switchTab("mcp");
  } else if (hash === "#storage" || hash === "#jwt" || hash === "#cookies") {
    switchTab("site-data");
    switchSiteSubTab(hash.slice(1));
  }

  await detectActiveTab();
  await Promise.all([loadCookies(), loadPageStorage(), refreshMcpStatus()]);
  renderJwtOutput("");
}

init();
