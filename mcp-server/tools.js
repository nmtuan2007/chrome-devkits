import { z } from "zod";
import { writeFile } from "node:fs/promises";

function jsonResult(data) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2)
      }
    ]
  };
}

function errorResult(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Error: ${message}`
      }
    ]
  };
}

function defineTools(server, callExtension) {
  const register = (name, description, inputSchema, handler) => {
    server.registerTool(
      name,
      {
        description,
        inputSchema
      },
      async (args) => {
        try {
          return await handler(args || {});
        } catch (err) {
          return errorResult(err);
        }
      }
    );
  };

  const forward = (method, description, inputSchema) => {
    register(method, description, inputSchema, async (args) => {
      const result = await callExtension(method, args);
      return jsonResult(result);
    });
  };

  /* ------------------------------------------------------------------------
     Browser & Tab Control
     ------------------------------------------------------------------------ */
  forward(
    "browser_list_tabs",
    "List all open browser tabs with id, url, title, active status, and whether DevTools debugger is attached.",
    {}
  );

  forward(
    "browser_get_active_tab",
    "Get details about the currently active browser tab (tabId, url, title, host, debuggerAttached).",
    {}
  );

  forward(
    "browser_navigate",
    "Navigate a tab to a URL, reload, go back, or go forward.",
    {
      tabId: z.number().int().optional().describe("Target tab ID (defaults to active tab)."),
      action: z.enum(["goto", "reload", "back", "forward"]).optional().default("goto"),
      url: z.string().optional().describe("Target URL when action is 'goto'."),
      waitUntilLoad: z.boolean().optional().default(true)
    }
  );

  forward(
    "browser_open_tab",
    "Open a new browser tab.",
    {
      url: z.string().optional().default("about:blank"),
      active: z.boolean().optional().default(true)
    }
  );

  forward(
    "browser_close_tab",
    "Close a browser tab by tabId (defaults to active tab).",
    {
      tabId: z.number().int().optional()
    }
  );

  forward(
    "browser_activate_tab",
    "Focus and activate a specific browser tab and its window.",
    {
      tabId: z.number().int()
    }
  );

  register(
    "browser_screenshot",
    "Capture a screenshot of the visible tab or full scrolling page (uses CDP when fullPage=true). Optionally save to a local file.",
    {
      tabId: z.number().int().optional(),
      fullPage: z.boolean().optional().default(false),
      format: z.enum(["png", "jpeg"]).optional().default("png"),
      quality: z.number().int().min(1).max(100).optional().default(90),
      savePath: z.string().optional().describe("Optional local file path to save the screenshot.")
    },
    async (args) => {
      const { savePath, ...params } = args;
      const result = await callExtension("browser_screenshot", params);
      if (savePath && result?.dataBase64) {
        await writeFile(savePath, Buffer.from(result.dataBase64, "base64"));
      }
      return {
        content: [
          {
            type: "image",
            data: result.dataBase64,
            mimeType: result.mimeType
          },
          {
            type: "text",
            text: JSON.stringify({
              tabId: result.tabId,
              url: result.url,
              fullPage: result.fullPage,
              mimeType: result.mimeType,
              savedTo: savePath || undefined
            })
          }
        ]
      };
    }
  );

  register(
    "browser_print_pdf",
    "Export the current page to PDF via Chrome DevTools Protocol (requires DevTools debugger).",
    {
      tabId: z.number().int().optional(),
      landscape: z.boolean().optional().default(false),
      printBackground: z.boolean().optional().default(true),
      savePath: z.string().optional().describe("Local file path to save the generated PDF.")
    },
    async (args) => {
      const { savePath, ...params } = args;
      const result = await callExtension("browser_print_pdf", params);
      if (savePath && result?.dataBase64) {
        await writeFile(savePath, Buffer.from(result.dataBase64, "base64"));
        return jsonResult({
          tabId: result.tabId,
          url: result.url,
          mimeType: result.mimeType,
          savedTo: savePath,
          bytes: Buffer.from(result.dataBase64, "base64").length
        });
      }
      return jsonResult(result);
    }
  );

  /* ------------------------------------------------------------------------
     DOM, Page Content & Arbitrary JS Execution
     ------------------------------------------------------------------------ */
  forward(
    "page_get_content",
    "Inspect page content in 'snapshot' mode (text + visible interactive elements with coordinates), 'text' mode, or 'html' mode.",
    {
      tabId: z.number().int().optional(),
      mode: z.enum(["snapshot", "text", "html"]).optional().default("snapshot"),
      selector: z.string().optional().describe("Optional CSS selector to scope extraction."),
      maxChars: z.number().int().min(500).max(300000).optional().default(60000)
    }
  );

  forward(
    "page_query_elements",
    "Query DOM elements by CSS selector or XPath and return attributes, text, value, visibility, and bounding boxes.",
    {
      tabId: z.number().int().optional(),
      selector: z.string().optional(),
      xpath: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional().default(50)
    }
  );

  forward(
    "page_execute_js",
    "Execute arbitrary JavaScript in the active tab (supports async/await and return values; uses CDP Runtime.evaluate in MAIN world when DevTools is enabled to bypass CSP).",
    {
      tabId: z.number().int().optional(),
      code: z.string().describe("JavaScript function body to execute, e.g. 'return document.title;' or 'const r = await fetch(...); return r.json();'"),
      world: z.enum(["MAIN", "ISOLATED"]).optional().default("MAIN"),
      awaitPromise: z.boolean().optional().default(true)
    }
  );

  forward(
    "page_interact",
    "Interact with page UI: click, dblclick, fill, type, select, check, hover, scroll, press_key, or wait_for_selector. Uses trusted CDP input when DevTools is attached.",
    {
      tabId: z.number().int().optional(),
      action: z.enum([
        "click",
        "dblclick",
        "fill",
        "type",
        "select",
        "check",
        "hover",
        "scroll",
        "press_key",
        "wait_for_selector"
      ]),
      selector: z.string().optional(),
      value: z.union([z.string(), z.boolean(), z.number()]).optional(),
      key: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      scrollX: z.number().optional(),
      scrollY: z.number().optional(),
      timeoutMs: z.number().int().optional().default(8000),
      preferCdp: z.boolean().optional().default(true)
    }
  );

  forward(
    "page_upload_file",
    "Upload local file(s) directly to an <input type='file'> element via CDP without opening an OS file dialog.",
    {
      tabId: z.number().int().optional(),
      selector: z.string().describe("CSS selector for the file input element."),
      files: z.array(z.string()).min(1).describe("Absolute local file paths.")
    }
  );

  forward(
    "page_fetch",
    "Perform an HTTP fetch() inside the page's authenticated session (credentials: 'include') or from extension background (bypasses CORS).",
    {
      tabId: z.number().int().optional(),
      url: z.string(),
      method: z.string().optional().default("GET"),
      headers: z.record(z.string()).optional(),
      body: z.union([z.string(), z.record(z.any()), z.array(z.any())]).optional(),
      inPageContext: z.boolean().optional().default(true)
    }
  );

  /* ------------------------------------------------------------------------
     Cookies, Storage, JWT & Site Data
     ------------------------------------------------------------------------ */
  forward(
    "cookies_get",
    "Read all cookies (including HttpOnly, Secure, SameSite) for the active tab or specified domain.",
    {
      tabId: z.number().int().optional(),
      domain: z.string().optional(),
      useRootDomain: z.boolean().optional().default(true),
      format: z.enum(["json", "netscape", "header", "curl"]).optional().default("json")
    }
  );

  forward(
    "cookies_set",
    "Create or update cookies (including HttpOnly/SameSite/Secure) using structured cookie objects or raw Netscape/JSON/Header text.",
    {
      cookies: z
        .array(
          z.object({
            name: z.string(),
            value: z.string(),
            domain: z.string(),
            path: z.string().optional().default("/"),
            secure: z.boolean().optional().default(false),
            httpOnly: z.boolean().optional().default(false),
            sameSite: z.enum(["no_restriction", "lax", "strict", "unspecified"]).optional(),
            expirationDate: z.number().optional(),
            url: z.string().optional()
          })
        )
        .optional(),
      rawImportText: z.string().optional(),
      fallbackUrl: z.string().optional()
    }
  );

  forward(
    "cookies_delete",
    "Delete a specific cookie by name or all cookies for a domain.",
    {
      tabId: z.number().int().optional(),
      domain: z.string().optional(),
      name: z.string().optional().describe("Cookie name; omit to clear all cookies for the domain.")
    }
  );

  forward(
    "storage_get",
    "Read localStorage, sessionStorage, document.cookie, and optionally IndexedDB database names for the tab.",
    {
      tabId: z.number().int().optional(),
      includeIndexedDb: z.boolean().optional().default(false)
    }
  );

  forward(
    "storage_set",
    "Write key-value entries into localStorage or sessionStorage on the tab.",
    {
      tabId: z.number().int().optional(),
      storageType: z.enum(["localStorage", "sessionStorage"]).optional().default("localStorage"),
      entries: z.record(z.string())
    }
  );

  forward(
    "storage_delete",
    "Delete specific keys or clear all keys in localStorage or sessionStorage.",
    {
      tabId: z.number().int().optional(),
      storageType: z.enum(["localStorage", "sessionStorage"]).optional().default("localStorage"),
      keys: z.array(z.string()).optional().describe("Keys to remove; omit or pass empty array to clear all.")
    }
  );

  forward(
    "jwt_inspect",
    "Decode a provided JWT or automatically scan cookies and storage on the active tab for JWT tokens.",
    {
      tabId: z.number().int().optional(),
      token: z.string().optional()
    }
  );

  forward(
    "site_clear_data",
    "Clear cookies, localStorage, sessionStorage, IndexedDB, serviceWorkers, and optionally cache for the site origin.",
    {
      tabId: z.number().int().optional(),
      origin: z.string().optional(),
      includeCache: z.boolean().optional().default(false),
      includeIndexedDb: z.boolean().optional().default(true)
    }
  );

  /* ------------------------------------------------------------------------
     DevTools / Chrome Debugger Protocol (CDP) Full Power
     ------------------------------------------------------------------------ */
  forward(
    "devtools_status",
    "Check whether Chrome DevTools debugger is attached on the tab and how many network/console events are buffered.",
    {
      tabId: z.number().int().optional()
    }
  );

  forward(
    "devtools_toggle",
    "Attach or detach chrome.debugger (DevTools Full Control) on a tab.",
    {
      tabId: z.number().int().optional(),
      enabled: z.boolean().optional().describe("Set true to attach, false to detach, or omit to toggle.")
    }
  );

  forward(
    "devtools_get_network",
    "List captured HTTP/XHR/Fetch network requests (headers, status, method, postData) recorded while DevTools is attached.",
    {
      tabId: z.number().int().optional(),
      urlIncludes: z.string().optional(),
      method: z.string().optional(),
      limit: z.number().int().min(1).max(400).optional().default(100),
      clear: z.boolean().optional().default(false)
    }
  );

  forward(
    "devtools_get_response_body",
    "Get the response body for a captured network requestId from devtools_get_network.",
    {
      tabId: z.number().int().optional(),
      requestId: z.string()
    }
  );

  forward(
    "devtools_get_console",
    "Read captured browser console logs and uncaught runtime exceptions recorded while DevTools is attached.",
    {
      tabId: z.number().int().optional(),
      level: z.string().optional().describe("Optional filter: log, info, warn, error, debug."),
      limit: z.number().int().min(1).max(400).optional().default(100),
      clear: z.boolean().optional().default(false)
    }
  );

  forward(
    "devtools_emulate",
    "Override viewport/device metrics, User-Agent, or network throttling/offline mode via CDP.",
    {
      tabId: z.number().int().optional(),
      width: z.number().int().optional(),
      height: z.number().int().optional(),
      deviceScaleFactor: z.number().optional().default(1),
      mobile: z.boolean().optional().default(false),
      userAgent: z.string().optional(),
      offline: z.boolean().optional(),
      latencyMs: z.number().optional()
    }
  );

  forward(
    "devtools_cdp_command",
    "Raw Chrome DevTools Protocol escape hatch: invoke ANY CDP method (e.g. Page.*, DOM.*, Network.*, Fetch.*, CSS.*, Performance.*, Storage.*) on the attached tab.",
    {
      tabId: z.number().int().optional(),
      method: z.string().describe("CDP method name, e.g. 'DOM.getDocument' or 'Network.setExtraHTTPHeaders'."),
      params: z.record(z.any()).optional().default({})
    }
  );

  /* ------------------------------------------------------------------------
     Downloads
     ------------------------------------------------------------------------ */
  forward(
    "downloads_start",
    "Start a file download through Chrome's download manager using current browser cookies/session.",
    {
      url: z.string(),
      filename: z.string().optional(),
      saveAs: z.boolean().optional().default(false)
    }
  );

  forward(
    "downloads_list",
    "List recent Chrome downloads and their status.",
    {
      limit: z.number().int().min(1).max(100).optional().default(20)
    }
  );
}

export { defineTools };
