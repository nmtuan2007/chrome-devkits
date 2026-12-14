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

/* ==========================================================================
   State
   ========================================================================== */

const state = {
  settings: { ...DEFAULT_SETTINGS },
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

async function copyText(text, successMsg = "Đã sao chép vào Clipboard!") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg, "ok");
    return true;
  } catch (err) {
    showToast(`Không thể sao chép: ${err.message}`, "err");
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
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    const active = btn.dataset.tab === tabId;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `panel-${tabId}`);
  });
}

/* ==========================================================================
   Active Tab & Domain Context
   ========================================================================== */

async function detectActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state.activeTab = tab || null;
    const info = extractHostFromUrl(tab?.url || "");
    state.activeHost = info.valid ? info.host : "";

    const badge = $("active-tab-badge");
    if (info.valid) {
      badge.textContent = info.host;
      badge.title = tab.url;
    } else {
      badge.textContent = "Trang hệ thống";
      badge.title = tab?.url || "Không có tab HTTP/HTTPS";
    }

    if (state.activeHost) {
      state.useRootScope = Boolean(state.settings.autoRootDomain);
      state.targetDomain = state.useRootScope
        ? getRootDomain(state.activeHost)
        : state.activeHost;
    }
  } catch {
    state.activeTab = null;
    state.activeHost = "";
  }
  syncDomainBar();
}

function syncDomainBar() {
  $("domain-input").value = state.targetDomain;
  const scopeBtn = $("btn-toggle-scope");
  scopeBtn.textContent = state.useRootScope ? "Root" : "Host";
  scopeBtn.classList.toggle("is-root", state.useRootScope);

  const isPinned =
    Boolean(state.targetDomain) &&
    state.settings.pinnedDomains.includes(state.targetDomain.toLowerCase());
  const pinBtn = $("btn-pin-domain");
  pinBtn.classList.toggle("is-pinned", isPinned);
  pinBtn.title = isPinned ? "Bỏ ghim domain này" : "Ghim domain hiện tại";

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
  primaryBtnLabel.textContent = state.settings.alwaysSaveAs ? "Lưu thành…" : "Tải về ngay";
}

function populateSettingsForm() {
  const s = state.settings;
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
  const prevSub = state.settings.includeSubdomains;
  const prevSess = state.settings.includeSessionCookies;
  const prevExp = state.settings.includeExpiredCookies;

  state.settings = await saveSettings(readSettingsDraftFromForm());
  state.selectedFormat = state.settings.defaultFormat;
  syncFormatPills();
  updatePathPreviews();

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
    state.cookiesError = err.message || "Không thể đọc cookies từ trình duyệt.";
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
        el("strong", {}, "Lỗi đọc cookie"),
        el("p", {}, state.cookiesError),
        el(
          "button",
          { type: "button", className: "btn btn-secondary btn-sm", onClick: loadCookies },
          "Thử lại"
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
        el("strong", {}, "Chưa chọn domain"),
        el(
          "p",
          {},
          "Mở một trang web HTTP/HTTPS hoặc nhập tên miền vào thanh phía trên để xem và xuất cookie."
        )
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
        el("strong", {}, "Không tìm thấy cookie phù hợp"),
        el(
          "p",
          {},
          state.rawCookies.length > 0
            ? "Có cookie nhưng đang bị ẩn bởi bộ lọc tìm kiếm hoặc cấu hình lọc."
            : `Chưa có cookie nào cho ${state.targetDomain}. Bạn có thể đăng nhập trên trang hoặc nhập cookie thủ công.`
        ),
        el(
          "button",
          {
            type: "button",
            className: "btn btn-secondary btn-sm",
            onClick: () => openImportCookiesModal()
          },
          "+ Nhập Cookie"
        )
      )
    );
    return;
  }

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
        el("div", { className: "item-preview" }, c.value || "(trống)")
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
            title: "Sao chép giá trị",
            onClick: () => copyText(c.value, `Đã copy giá trị ${c.name}`)
          },
          "Copy"
        ),
        el(
          "button",
          {
            type: "button",
            className: "btn btn-danger-ghost btn-xs",
            title: "Xóa cookie này",
            onClick: () => removeSingleCookie(c)
          },
          "Xóa"
        )
      )
    );

    if (!isExpanded) {
      return el("div", { className: "item-card" }, head);
    }

    const expiryText = c.expirationDate
      ? new Date(c.expirationDate * 1000).toLocaleString("vi-VN")
      : "Khi đóng trình duyệt (Session)";

    const details = el(
      "div",
      { className: "item-details" },
      el(
        "div",
        { className: "meta-grid" },
        el("div", { className: "meta-cell" }, el("span", {}, "Domain"), el("code", {}, c.domain)),
        el("div", { className: "meta-cell" }, el("span", {}, "Path"), el("code", {}, c.path || "/")),
        el("div", { className: "meta-cell" }, el("span", {}, "Hết hạn"), el("code", {}, expiryText)),
        el("div", { className: "meta-cell" }, el("span", {}, "SameSite"), el("code", {}, c.sameSite || "unspecified"))
      ),
      el("div", { className: "value-box" }, c.value || "(empty)"),
      decodedInfo && decodedInfo.kind !== "raw" && decodedInfo.kind !== "empty" && decodedInfo.kind !== "jwt"
        ? el(
            "div",
            {},
            el("span", { className: "field-hint" }, `Giải mã (${decodedInfo.kind}):`),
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
              "Giải mã JWT"
            )
          : null,
        el(
          "button",
          {
            type: "button",
            className: "btn btn-secondary btn-xs",
            onClick: () => openCookieEditorModal(c)
          },
          "Sửa"
        ),
        el(
          "button",
          {
            type: "button",
            className: "btn btn-ghost btn-xs",
            onClick: () => copyText(`${c.name}=${c.value}`, "Đã copy cặp key=value")
          },
          "Copy key=value"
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
    showToast(`Đã xóa cookie "${cookie.name}"`, "ok");
    await loadCookies();
  } catch (err) {
    showToast(`Lỗi xóa cookie: ${err.message}`, "err");
  }
}

async function clearDomainCookies() {
  if (!state.clearConfirmArmed) {
    state.clearConfirmArmed = true;
    $("btn-clear-domain-cookies").textContent = "Nhấn lần nữa để xác nhận XÓA HẾT!";
    clearTimeout(state.clearConfirmTimer);
    state.clearConfirmTimer = setTimeout(() => {
      state.clearConfirmArmed = false;
      $("btn-clear-domain-cookies").textContent = "Xóa toàn bộ cookie của domain này";
    }, 3500);
    return;
  }

  state.clearConfirmArmed = false;
  $("btn-clear-domain-cookies").textContent = "Xóa toàn bộ cookie của domain này";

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
  showToast(`Đã xóa ${deleted} cookies của ${state.targetDomain}`, "ok");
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
        showToast(`Lỗi tải file: ${chrome.runtime.lastError.message}`, "err");
        return;
      }
      if (downloadId) {
        showToast(
          saveAs
            ? `Đang lưu ${pathInfo.filename}…`
            : `Đã lưu ${state.filteredCookies.length} cookies → ${pathInfo.displayPath}`,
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
  copyText(content, `Đã copy ${state.filteredCookies.length} cookies (${FORMAT_META[formatId].shortLabel})`);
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

  const nameInput = el("input", { type: "text", value: existing?.name || "", placeholder: "vd: session_id", required: "true" });
  const valueInput = el("textarea", { className: "code-textarea", rows: "3", placeholder: "Giá trị cookie..." }, existing?.value || "");
  const domainInput = el("input", { type: "text", value: defaultDomain, placeholder: "example.com" });
  const pathInput = el("input", { type: "text", value: existing?.path || "/" });
  const expInput = el("input", { type: "number", value: existing?.session ? "" : String(defaultExp), placeholder: "Để trống = Session cookie" });

  const secureCheck = el("input", { type: "checkbox", ...(existing ? (existing.secure ? { checked: "true" } : {}) : { checked: "true" }) });
  const httpOnlyCheck = el("input", { type: "checkbox", ...(existing?.httpOnly ? { checked: "true" } : {}) });

  const form = el(
    "form",
    {
      className: "modal-form",
      onSubmit: async (e) => {
        e.preventDefault();
        const name = nameInput.value.trim();
        const domain = domainInput.value.trim();
        if (!name || !domain) {
          showToast("Tên cookie và domain không được trống.", "warn");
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
          showToast(isEdit ? `Đã cập nhật "${name}"` : `Đã thêm cookie "${name}"`, "ok");
          if (!state.targetDomain) await setTargetDomain(domain, false);
          else await loadCookies();
        } catch (err) {
          showToast(`Lỗi lưu cookie: ${err.message}`, "err");
        }
      }
    },
    el("div", { className: "field-group" }, el("label", {}, "Tên Cookie"), nameInput),
    el("div", { className: "field-group" }, el("label", {}, "Giá trị"), valueInput),
    el(
      "div",
      { className: "two-col" },
      el("div", { className: "field-group" }, el("label", {}, "Domain"), domainInput),
      el("div", { className: "field-group" }, el("label", {}, "Path"), pathInput)
    ),
    el("div", { className: "field-group" }, el("label", {}, "Expiration (Unix timestamp, trống = Session)"), expInput),
    el(
      "div",
      { className: "modal-checks" },
      el("label", {}, secureCheck, "Secure"),
      el("label", {}, httpOnlyCheck, "HttpOnly")
    ),
    el(
      "div",
      { className: "modal-actions" },
      el("button", { type: "button", className: "btn btn-ghost btn-sm", onClick: closeModal }, "Hủy"),
      el("button", { type: "submit", className: "btn btn-primary btn-sm" }, isEdit ? "Lưu thay đổi" : "Thêm Cookie")
    )
  );

  openModal(isEdit ? `Sửa Cookie: ${existing.name}` : "Thêm Cookie mới", form);
}

function openImportCookiesModal() {
  const textarea = el("textarea", {
    className: "code-textarea",
    rows: "7",
    placeholder: "Dán nội dung JSON array, Netscape cookies.txt, hoặc chuỗi Cookie Header (key=val; ...) vào đây..."
  });
  const fileInput = el("input", { type: "file", accept: ".txt,.json", className: "hidden" });
  const statusHint = el("small", { className: "field-hint" }, "Hỗ trợ JSON (Puppeteer/EditThisCookie), Netscape cookies.txt, và Cookie Header.");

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
          showToast(parsed.warnings[0] || "Không có cookie hợp lệ để nhập.", "warn");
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
            ? `Đã nhập ${success} cookies (${failed} lỗi).`
            : `Đã nhập thành công ${success} cookies (${parsed.format.toUpperCase()})!`,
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
        "Chọn file…"
      )
    ),
    fileInput,
    textarea,
    el(
      "div",
      { className: "modal-actions" },
      el("button", { type: "button", className: "btn btn-ghost btn-sm", onClick: closeModal }, "Hủy"),
      el("button", { type: "submit", className: "btn btn-primary btn-sm" }, "Nhập vào trình duyệt")
    )
  );

  openModal("Nhập Cookie (Import)", form);
}

/* ==========================================================================
   Storage & Page Tools
   ========================================================================== */

function canScriptActiveTab() {
  return Boolean(state.activeTab?.id) && !isRestrictedUrl(state.activeTab?.url);
}

async function loadPageStorage() {
  state.storageLoading = true;
  state.storageError = "";
  renderStorageList();

  if (!canScriptActiveTab()) {
    state.storageLoading = false;
    state.storageEntries = { localStorage: [], sessionStorage: [] };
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
    renderStorageList();
    refreshJwtDetection();
  } catch (err) {
    state.storageLoading = false;
    state.storageError = err.message || "Không thể truy cập Storage trên trang này.";
    state.storageEntries = { localStorage: [], sessionStorage: [] };
    renderStorageList();
  }
}

async function mutatePageStorage(action, key = "", value = "") {
  if (!canScriptActiveTab()) {
    showToast("Không hỗ trợ chỉnh sửa Storage trên trang hệ thống.", "warn");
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
    showToast(`Lỗi cập nhật ${state.storageType}: ${err.message}`, "err");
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
        el("strong", {}, "Trang bị hạn chế bởi Chrome"),
        el("p", {}, "Mở một trang web HTTP/HTTPS thông thường để kiểm tra và chỉnh sửa localStorage / sessionStorage.")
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
        el("strong", {}, "Không thể đọc Storage"),
        el("p", {}, state.storageError),
        el("button", { type: "button", className: "btn btn-secondary btn-sm", onClick: loadPageStorage }, "Thử lại")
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
        el("strong", {}, `${state.storageType} đang trống`),
        el("p", {}, q ? "Không có key nào khớp từ khóa tìm kiếm." : "Trang này chưa lưu dữ liệu nào tại đây.")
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
        el("div", { className: "item-preview" }, it.value || "(trống)")
      ),
      el(
        "div",
        { className: "item-quick-actions", onClick: (e) => e.stopPropagation() },
        el(
          "button",
          {
            type: "button",
            className: "btn btn-ghost btn-xs",
            onClick: () => copyText(it.value, `Đã copy ${it.key}`)
          },
          "Copy"
        ),
        el(
          "button",
          {
            type: "button",
            className: "btn btn-danger-ghost btn-xs",
            onClick: async () => {
              if (await mutatePageStorage("remove", it.key)) {
                showToast(`Đã xóa "${it.key}"`, "ok");
              }
            }
          },
          "Xóa"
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
        el("div", { className: "value-box" }, it.value || "(empty)"),
        decodedInfo && decodedInfo.kind !== "raw" && decodedInfo.kind !== "empty" && decodedInfo.kind !== "jwt"
          ? el(
              "div",
              {},
              el("span", { className: "field-hint" }, `Định dạng (${decodedInfo.kind}):`),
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
                "Giải mã JWT"
              )
            : null,
          el(
            "button",
            {
              type: "button",
              className: "btn btn-secondary btn-xs",
              onClick: () => openStorageEditorModal(it)
            },
            "Sửa"
          )
        )
      )
    );
  });

  container.replaceChildren(...cards);
}

function openStorageEditorModal(existing = null) {
  const isEdit = Boolean(existing);
  const keyInput = el("input", { type: "text", value: existing?.key || "", placeholder: "Tên key..." });
  const valInput = el("textarea", { className: "code-textarea", rows: "5", placeholder: "Giá trị..." }, existing?.value || "");

  const form = el(
    "form",
    {
      className: "modal-form",
      onSubmit: async (e) => {
        e.preventDefault();
        const k = keyInput.value.trim();
        if (!k) {
          showToast("Tên key không được trống.", "warn");
          return;
        }
        if (isEdit && existing.key !== k) {
          await mutatePageStorage("remove", existing.key);
        }
        const ok = await mutatePageStorage("set", k, valInput.value);
        if (ok) {
          closeModal();
          showToast(isEdit ? `Đã cập nhật "${k}"` : `Đã thêm "${k}"`, "ok");
        }
      }
    },
    el("div", { className: "field-group" }, el("label", {}, `Key (${state.storageType})`), keyInput),
    el("div", { className: "field-group" }, el("label", {}, "Value"), valInput),
    el(
      "div",
      { className: "modal-actions" },
      el("button", { type: "button", className: "btn btn-ghost btn-sm", onClick: closeModal }, "Hủy"),
      el("button", { type: "submit", className: "btn btn-primary btn-sm" }, "Lưu")
    )
  );

  openModal(isEdit ? `Sửa ${state.storageType}` : `Thêm vào ${state.storageType}`, form);
}

function exportStorageJson() {
  const items = state.storageEntries[state.storageType] || [];
  if (!items.length) {
    showToast(`${state.storageType} đang trống.`, "warn");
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
        showToast(`Lỗi tải file: ${chrome.runtime.lastError.message}`, "err");
      } else if (id) {
        showToast(`Đã xuất ${items.length} keys → ${pathInfo.displayPath}`, "ok");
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
    container.replaceChildren(
      el("span", { className: "field-hint" }, "Chưa phát hiện JWT trong Cookies hay Storage của trang hiện tại.")
    );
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
  switchTab("jwt");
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
        el("strong", {}, "Sẵn sàng giải mã JWT"),
        el("p", {}, "Dán token JWT vào ô phía trên hoặc chọn token được tự động phát hiện.")
      )
    );
    return;
  }

  const res = decodeJwt(trimmed);
  if (!res.valid) {
    container.replaceChildren(
      el(
        "div",
        { className: "state-box error" },
        el("div", { className: "state-icon" }, "⚠️"),
        el("strong", {}, "Token không hợp lệ"),
        el("p", {}, res.error)
      )
    );
    return;
  }

  const headerJson = JSON.stringify(res.header, null, 2);
  const payloadJson = JSON.stringify(res.payload, null, 2);

  container.replaceChildren(
    el(
      "div",
      { className: `jwt-status-banner ${res.expStatus}` },
      el("span", {}, res.expText),
      res.expiresAt ? el("span", {}, res.expiresAt.toLocaleString("vi-VN")) : null
    ),
    el(
      "div",
      { className: "card" },
      el(
        "div",
        { className: "card-row-between" },
        el("span", { className: "section-title" }, "Header"),
        el(
          "button",
          { type: "button", className: "btn btn-ghost btn-xs", onClick: () => copyText(headerJson, "Đã copy JWT Header") },
          "Copy"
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
        el("span", { className: "section-title" }, "Payload"),
        el(
          "button",
          { type: "button", className: "btn btn-ghost btn-xs", onClick: () => copyText(payloadJson, "Đã copy JWT Payload") },
          "Copy"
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

  // Quick Power Bar: DevTools button
  const powerBtn = $("btn-power-devtools");
  const powerLabel = $("power-devtools-label");
  if (powerBtn && powerLabel) {
    powerBtn.classList.toggle("active", isDevToolsOn);
    powerLabel.textContent = isDevToolsOn
      ? "DevTools: ĐANG BẬT (Full quyền)"
      : "Bật DevTools (Full quyền)";
  }

  // Quick Power Bar: MCP status pill & tab dot
  const wsStatus = status.mcpEnabled ? status.wsStatus || "disconnected" : "disabled";
  const statusLabelMap = {
    connected: "MCP: Online",
    connecting: "MCP: Đang nối...",
    disconnected: "MCP: Offline",
    error: "MCP: Lỗi kết nối",
    disabled: "MCP: Đang tắt"
  };

  const mcpPill = $("btn-power-mcp");
  const mcpLabel = $("power-mcp-label");
  const navDot = $("badge-mcp-dot");
  if (mcpPill && mcpLabel) {
    mcpPill.className = `mcp-status-pill ${wsStatus}`;
    mcpLabel.textContent = statusLabelMap[wsStatus] || "MCP: Offline";
  }
  if (navDot) {
    navDot.className = `nav-status-dot ${wsStatus}`;
  }

  // MCP Tab controls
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
    panelToggleBtn.textContent = isDevToolsOn
      ? "Tắt DevTools trên tab này"
      : "Bật DevTools trên tab này";
    panelToggleBtn.className = isDevToolsOn ? "btn btn-danger-ghost" : "btn btn-primary";
  }

  const serverPowerBtn = $("btn-mcp-server-power");
  if (serverPowerBtn) {
    const isConnected = wsStatus === "connected";
    serverPowerBtn.textContent = isConnected ? "Stop Server" : "Start Server";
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

  // Activity log list
  const logList = $("mcp-activity-list");
  if (logList) {
    const logs = status.activityLogs || [];
    if (!logs.length) {
      logList.replaceChildren(el("div", { className: "mcp-activity-empty" }, "Chưa có lệnh MCP nào được thực thi."));
    } else {
      logList.replaceChildren(
        ...logs.map((item) => {
          const timeStr = new Date(item.time).toLocaleTimeString("vi-VN", { hour12: false });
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
    showToast("Không có tab đang mở.", "warn");
    return;
  }
  try {
    const res = await sendBgMessage({
      type: "TOGGLE_DEBUGGER",
      tabId: state.activeTab.id
    });
    if (!res?.ok) throw new Error(res?.error || "Lỗi không xác định");
    renderMcpStatus(res.status);
    showToast(
      res.result?.attached
        ? "Đã bật DevTools Full Quyền trên tab này!"
        : "Đã tắt DevTools trên tab này.",
      "ok"
    );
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
        showToast("Cần chạy lệnh cài Native Host 1 lần để bật nút Start Server!", "warn");
      } else {
        showToast(res?.error || "Thao tác thất bại.", "err");
      }
      return;
    }

    $("mcp-native-install-box")?.classList.add("hidden");
    showToast(
      isConnected ? "Đã dừng Local Bridge Server." : "Đã khởi động Local Bridge Server!",
      "ok"
    );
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
  // Navigation tabs
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Quick Power Bar (DevTools + MCP)
  $("btn-power-devtools").addEventListener("click", toggleDevToolsOnActiveTab);
  $("btn-power-mcp").addEventListener("click", () => switchTab("mcp"));

  // MCP Panel events
  $("btn-mcp-toggle-devtools").addEventListener("click", toggleDevToolsOnActiveTab);
  $("btn-mcp-server-power").addEventListener("click", toggleBridgeServerPower);
  $("btn-copy-native-install").addEventListener("click", () => {
    const cmd = $("mcp-native-install-cmd")?.textContent || "";
    copyText(cmd, "Đã copy lệnh cài Native Host! Chạy 1 lần trong thư mục repo.");
  });
  $("btn-mcp-reconnect").addEventListener("click", async () => {
    await persistMcpSettingsFromForm();
    const res = await sendBgMessage({ type: "RECONNECT_BRIDGE" });
    if (res?.ok) {
      renderMcpStatus(res.status);
      showToast("Đang kết nối lại Local Bridge...", "ok");
    }
  });
  $("btn-mcp-clear-logs").addEventListener("click", async () => {
    const res = await sendBgMessage({ type: "CLEAR_LOGS", tabId: state.activeTab?.id });
    if (res?.ok) {
      renderMcpStatus(res.status);
      showToast("Đã xóa log MCP & DevTools!", "ok");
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
    $("btn-mcp-toggle-token").textContent = isHidden ? "Ẩn" : "Hiện";
  });

  $("btn-mcp-regen-token").addEventListener("click", async () => {
    const nextToken = generateMcpToken();
    $("mcp-token").value = nextToken;
    await persistMcpSettingsFromForm();
    showToast("Đã tạo Auth Token mới!", "ok");
  });

  $("btn-mcp-copy-token").addEventListener("click", () => {
    copyText(state.settings.mcpToken || "", "Đã copy Auth Token!");
  });

  $("btn-copy-mcp-json").addEventListener("click", () => {
    copyText(buildMcpClientConfigJson(), "Đã copy MCP Config JSON! Nhớ thay <PATH_TO_REPO>.");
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
    copyText(cmd, "Đã copy lệnh chạy Bridge!");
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
      showToast("Chưa có domain để ghim.", "warn");
      return;
    }
    const current = state.settings.pinnedDomains || [];
    const exists = current.includes(dom);
    const nextPins = exists ? current.filter((d) => d !== dom) : [dom, ...current];
    state.settings = await saveSettings({ pinnedDomains: nextPins });
    syncDomainBar();
    showToast(exists ? `Đã bỏ ghim ${dom}` : `Đã ghim ${dom}`, "ok");
  });

  $("btn-cycle-theme").addEventListener("click", async () => {
    const order = ["midnight", "aurora", "light"];
    const next = order[(order.indexOf(state.settings.theme) + 1) % order.length];
    state.settings = await saveSettings({ theme: next });
    applyTheme(next);
    showToast(`Giao diện: ${next}`, "info");
  });

  $("btn-refresh").addEventListener("click", async () => {
    await detectActiveTab();
    await Promise.all([loadCookies(), loadPageStorage()]);
    showToast("Đã làm mới dữ liệu!", "ok");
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
    await Promise.all([loadCookies(), refreshMcpStatus()]);
  });

  $("btn-toggle-scope").addEventListener("click", () => {
    const nextRoot = !state.useRootScope;
    const base = state.activeHost || state.targetDomain;
    if (!base) return;
    setTargetDomain(base, nextRoot);
  });

  // Cookies tab actions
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

  // Storage & Tools tab
  $("btn-copy-clean-url").addEventListener("click", () => {
    if (!state.activeTab?.url || isRestrictedUrl(state.activeTab.url)) {
      showToast("Tab hiện tại không có URL HTTP/HTTPS.", "warn");
      return;
    }
    const { url, removed } = cleanTrackingParams(state.activeTab.url);
    copyText(
      url,
      removed > 0 ? `Đã copy Clean URL (xóa ${removed} tracking params)` : "Đã copy URL (không có tracking params)"
    );
  });

  $("btn-copy-curl").addEventListener("click", () => {
    const ctx = getExportContext();
    const cmd = formatCookiesByType("curl", state.filteredCookies, ctx);
    copyText(cmd, "Đã copy lệnh cURL!");
  });

  $("btn-copy-ua").addEventListener("click", () => {
    copyText(navigator.userAgent, "Đã copy User-Agent!");
  });

  $("btn-clear-site-data").addEventListener("click", () => {
    if (!state.targetDomain) {
      showToast("Chưa có domain mục tiêu.", "warn");
      return;
    }
    const confirmBox = el(
      "div",
      { className: "modal-form" },
      el(
        "p",
        { style: "margin:0;color:var(--text-secondary)" },
        `Thao tác này sẽ xóa toàn bộ Cookies của "${state.targetDomain}" và xóa localStorage / sessionStorage của tab hiện tại.`
      ),
      el(
        "div",
        { className: "modal-actions" },
        el("button", { type: "button", className: "btn btn-ghost btn-sm", onClick: closeModal }, "Hủy"),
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
              showToast(`Đã dọn sạch ${count} cookies & Storage!`, "ok");
            }
          },
          "Xóa sạch dữ liệu trang"
        )
      )
    );
    openModal("Xác nhận Clear Site Data", confirmBox);
  });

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
      showToast(`${state.storageType} đang trống.`, "warn");
      return;
    }
    if (await mutatePageStorage("clear")) {
      showToast(`Đã xóa toàn bộ ${state.storageType}!`, "ok");
    }
  });

  // JWT tab
  $("btn-rescan-jwt").addEventListener("click", async () => {
    await Promise.all([loadCookies(), loadPageStorage()]);
    showToast(`Tìm thấy ${state.detectedJwts.length} JWT token`, "ok");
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
      showToast("Trình duyệt chặn đọc Clipboard tự động, hãy nhấn Ctrl+V.", "warn");
    }
  });

  // Settings form
  const settingInputs = [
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
    node.addEventListener("input", updatePathPreviews);
    node.addEventListener("change", persistSettingsFromForm);
  }

  document.querySelectorAll("[data-target='set-subfolder'] .token-chip").forEach((chip) => {
    chip.addEventListener("click", async () => {
      $("set-subfolder").value = chip.dataset.value;
      await persistSettingsFromForm();
      showToast("Đã cập nhật thư mục lưu", "ok");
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
      showToast(`Đã chọn giao diện ${choice}`, "ok");
    });
  });

  $("btn-reset-settings").addEventListener("click", async () => {
    state.settings = await resetSettings();
    state.selectedFormat = state.settings.defaultFormat;
    populateSettingsForm();
    populateMcpForm();
    syncFormatPills();
    syncDomainBar();
    applyCookieFilters();
    refreshMcpStatus();
    showToast("Đã khôi phục cấu hình mặc định!", "ok");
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

  populateSettingsForm();
  populateMcpForm();
  syncFormatPills();
  bindEvents();

  if (window.location.hash === "#settings") {
    switchTab("settings");
  } else if (window.location.hash === "#mcp") {
    switchTab("mcp");
  }

  await detectActiveTab();
  await Promise.all([loadCookies(), loadPageStorage(), refreshMcpStatus()]);
  renderJwtOutput("");
}

init();
