# Chrome DevKit

**Chrome DevKit** (v2.1.0) là bộ Chrome Extension (Manifest V3) kết hợp với **Local Node.js MCP Server & WebSocket Bridge**, giúp lập trình viên thao tác nhanh Cookies, Storage, JWT, cURL ngay trên popup trình duyệt và cho phép các AI Agent (**Claude Code**, **Codex CLI**, **Antigravity**, v.v.) điều khiển trình duyệt qua **Model Context Protocol (MCP)** và **Chrome DevTools Protocol (CDP)**.

---

## Tính năng chính

### Chrome Extension (Popup UI)
- **Quản lý Cookies toàn diện**: Xem, tìm kiếm, lọc (`Tất cả` / `Auth` / `Session`), thêm, sửa, xóa (hỗ trợ `HttpOnly`, `Secure`, `SameSite`, `expirationDate`).
- **Xuất & Nhập Cookies đa định dạng**: Export sang **Netscape** (`.txt` — tương thích `yt-dlp`, `curl`, `wget`, `aria2`), **JSON** (`.json` — Puppeteer, Playwright), **Cookie Header** (`.txt`) và **cURL Snippet** (`.sh`), kèm cấu hình thư mục con và mẫu tên file (`{domain}`, `{host}`, `{date}`, `{time}`, `{format}`, `{ext}`).
- **Storage Inspector & Quick Tools**: Xem, tìm kiếm, thêm, sửa, xóa, xuất JSON cho `localStorage` và `sessionStorage`; sao chép nhanh Clean URL (xóa `utm_`, `fbclid`, `gclid`), cURL kèm Cookie & UA, User-Agent, hoặc dọn dữ liệu site (`Clear Site Data`).
- **JWT Decoder**: Tự động quét và phát hiện JWT trong cookies/storage của tab đang mở, đồng thời giải mã header/payload/trạng thái hết hạn.
- **DevTools Quick Power Bar & Theme**: Bật/tắt `chrome.debugger` trực tiếp trên tab, ghim domain hay dùng, hỗ trợ 3 theme (`Midnight`, `Aurora`, `Crisp Light`).

### MCP Server & Local Bridge (`mcp-server/`)
- **Hỗ trợ cả 2 chuẩn MCP**: `stdio` (`mcp-server/index.js`, tự động spawn `bridge.js` chạy nền) và `Streamable HTTP` (`http://127.0.0.1:17389/mcp`).
- **31 MCP Tools** chia làm 5 nhóm: Tab & Browser, DOM & JS Execution, Cookies & Storage & JWT, DevTools CDP (Network/Console/Emulation/Raw CDP), và Downloads.
- **1-Click Start/Stop Server trong Popup (Windows)**: Hỗ trợ đăng ký Native Messaging Host (`com.chromedevkit.bridge`) cho Chrome, Edge và Brave để bật/tắt bridge trực tiếp từ popup mà không cần mở terminal.
- **Bảo mật cục bộ nhiều lớp**:
  - Chỉ lắng nghe trên `127.0.0.1` (loopback).
  - Kiểm tra `Origin` (`chrome-extension://...`) khi nâng cấp WebSocket để chặn trang web bên ngoài kết nối trái phép.
  - Xác thực **Auth Token** bằng `timingSafeEqual`.
  - Phân quyền chi tiết ngay trong popup: bật/tắt quyền DevTools/CDP, thực thi JS (`MAIN`/`ISOLATED`), ghi/xóa Cookie & Storage, hoặc bật **Read-Only Lock**.

---

## Kiến trúc hệ thống

```text
┌────────────────────────────────────┐
│  AI Client (Claude / Codex / AGY)  │
└─────────────────┬──────────────────┘
                  │ MCP (stdio hoặc Streamable HTTP /mcp)
                  ▼
┌────────────────────────────────────┐
│  mcp-server/index.js  (stdio)      │
│  mcp-server/bridge.js (127.0.0.1)  │◄── Native Messaging (tùy chọn, Windows)
└─────────────────┬──────────────────┘
                  │ WebSocket ws://127.0.0.1:17389/extension
                  │ (Origin check + Bearer/Query Token)
                  ▼
┌────────────────────────────────────┐
│  Chrome DevKit Extension (MV3)     │
│  src/background.js + chrome.* APIs │
│  + chrome.debugger (CDP)           │
└────────────────────────────────────┘
```

---

## Yêu cầu hệ thống

- **Node.js** `>= 20` (khuyến nghị Node 20 hoặc 22 LTS)
- **Trình duyệt Chromium**: Google Chrome, Microsoft Edge hoặc Brave

---

## Cài đặt nhanh

### 1. Clone repository & cài đặt dependencies

```bash
git clone git@github.com:nmtuan2007/chrome-devkits.git
cd chrome-devkits/mcp-server
npm install
```

### 2. Load Extension vào trình duyệt

1. Mở `chrome://extensions` (hoặc `edge://extensions` / `brave://extensions`).
2. Bật **Developer mode**.
3. Chọn **Load unpacked** và trỏ tới thư mục gốc của repository (`chrome-devkits/`).
4. Mở popup **Chrome DevKit** -> chuyển sang tab **MCP** để lấy **Auth Token** (hoặc bấm **Copy MCP Config (JSON)**).

### 3. (Tùy chọn) Bật nút Start/Stop Server 1-Click trên Windows

Chrome không cho phép extension tự khởi chạy tiến trình Node.js nếu chưa đăng ký Native Messaging Host. Chạy lệnh sau một lần duy nhất (thay `<EXTENSION_ID>` bằng 32 ký tự ID của extension):

```bash
node mcp-server/install-native-host.js <EXTENSION_ID>
```

> **Mẹo:** Trong tab **MCP** của popup Chrome DevKit có nút **Copy lệnh cài 1 lần** điền sẵn Extension ID cho bạn.

Sau khi cài đặt thành công, bạn có thể bấm **Start Server** / **Stop Server** trực tiếp trong popup trên Chrome, Edge hoặc Brave.

---

## Cấu hình MCP Client

### Cách 1 — Stdio MCP (Khuyên dùng)

`mcp-server/index.js` tự động kiểm tra và khởi chạy `bridge.js` chạy nền nếu chưa chạy, cho phép nhiều MCP client (Claude Code, Codex CLI, Antigravity) dùng chung một bridge tại `127.0.0.1:17389`.

```json
{
  "mcpServers": {
    "chrome-devkit": {
      "command": "node",
      "args": ["/path/to/chrome-devkits/mcp-server/index.js"],
      "env": {
        "CHROME_DEVKIT_PORT": "17389",
        "CHROME_DEVKIT_TOKEN": "<PASTE_TOKEN_FROM_EXTENSION>"
      }
    }
  }
}
```

### Cách 2 — Standalone Bridge + Streamable HTTP MCP

Chạy bridge thủ công:

```bash
node mcp-server/bridge.js --port 17389 --token <PASTE_TOKEN_FROM_EXTENSION>
```

Các endpoint của bridge:
- **Extension WebSocket:** `ws://127.0.0.1:17389/extension`
- **Streamable HTTP MCP:** `http://127.0.0.1:17389/mcp` (header `Authorization: Bearer <TOKEN>`)
- **HTTP RPC:** `POST http://127.0.0.1:17389/rpc` (header `Authorization: Bearer <TOKEN>`)
- **Health check:** `GET http://127.0.0.1:17389/health`

---

## Danh sách 31 MCP Tools

<details>
<summary><strong>1. Browser &amp; Tab Control (8 tools)</strong></summary>

| Tool | Mô tả |
| --- | --- |
| `browser_list_tabs` | Liệt kê tất cả tab đang mở kèm `id`, `url`, `title`, `active`, `debuggerAttached` |
| `browser_get_active_tab` | Lấy thông tin chi tiết tab đang active |
| `browser_navigate` | Điều hướng (`goto`, `reload`, `back`, `forward`) |
| `browser_open_tab` | Mở tab mới với URL chỉ định |
| `browser_close_tab` | Đóng tab theo `tabId` |
| `browser_activate_tab` | Chuyển focus sang một tab và cửa sổ cụ thể |
| `browser_screenshot` | Chụp ảnh màn hình (`visible` hoặc `fullPage` qua CDP), tùy chọn lưu ra file (`savePath`) |
| `browser_print_pdf` | Xuất trang hiện tại ra PDF qua CDP (tùy chọn lưu ra `savePath`) |

</details>

<details>
<summary><strong>2. DOM, Page Content &amp; JS Execution (6 tools)</strong></summary>

| Tool | Mô tả |
| --- | --- |
| `page_get_content` | Trích xuất nội dung trang ở chế độ `snapshot`, `text`, hoặc `html` |
| `page_query_elements` | Truy vấn DOM theo CSS selector hoặc XPath, trả về thuộc tính, text, visibility và bounding box |
| `page_execute_js` | Thực thi JavaScript (`MAIN` hoặc `ISOLATED` world), hỗ trợ `async/await`; dùng CDP `Runtime.evaluate` để vượt CSP khi DevTools đang bật |
| `page_interact` | Tương tác UI (`click`, `dblclick`, `fill`, `type`, `select`, `check`, `hover`, `scroll`, `press_key`, `wait_for_selector`) với trusted input qua CDP |
| `page_upload_file` | Upload file cục bộ trực tiếp vào `<input type="file">` qua CDP không cần hộp thoại OS |
| `page_fetch` | Gửi HTTP `fetch()` trong ngữ cảnh phiên đăng nhập của trang hoặc từ background (vượt CORS) |

</details>

<details>
<summary><strong>3. Cookies, Storage, JWT &amp; Site Data (8 tools)</strong></summary>

| Tool | Mô tả |
| --- | --- |
| `cookies_get` | Đọc toàn bộ cookies (gồm `HttpOnly`, `Secure`, `SameSite`) theo định dạng `json`, `netscape`, `header`, hoặc `curl` |
| `cookies_set` | Tạo/cập nhật cookie từ danh sách object hoặc raw text (JSON / Netscape / Header) |
| `cookies_delete` | Xóa một cookie theo tên hoặc xóa toàn bộ cookie của domain |
| `storage_get` | Đọc `localStorage`, `sessionStorage`, `document.cookie` và danh sách IndexedDB |
| `storage_set` | Ghi key-value vào `localStorage` hoặc `sessionStorage` |
| `storage_delete` | Xóa các key chỉ định hoặc xóa toàn bộ `localStorage` / `sessionStorage` |
| `jwt_inspect` | Giải mã JWT cung cấp sẵn hoặc tự động quét JWT trong cookie/storage của tab |
| `site_clear_data` | Xóa cookies, `localStorage`, `sessionStorage`, IndexedDB, serviceWorkers và tùy chọn cache cho origin |

</details>

<details>
<summary><strong>4. DevTools &amp; Chrome Debugger Protocol — CDP (7 tools)</strong></summary>

| Tool | Mô tả |
| --- | --- |
| `devtools_status` | Kiểm tra trạng thái attach `chrome.debugger` và số sự kiện Network/Console đang đệm |
| `devtools_toggle` | Bật/tắt `chrome.debugger` trên tab chỉ định |
| `devtools_get_network` | Lấy danh sách request HTTP/XHR/Fetch (headers, status, method, `postData`) |
| `devtools_get_response_body` | Lấy nội dung response body theo `requestId` |
| `devtools_get_console` | Đọc console logs và runtime exceptions thu thập được |
| `devtools_emulate` | Giả lập kích thước màn hình/thiết bị, User-Agent, offline hoặc độ trễ mạng |
| `devtools_cdp_command` | Gọi trực tiếp bất kỳ lệnh CDP thô nào (`Page.*`, `DOM.*`, `Network.*`, `Fetch.*`, `CSS.*`, `Performance.*`, `Storage.*`) |

</details>

<details>
<summary><strong>5. Downloads (2 tools)</strong></summary>

| Tool | Mô tả |
| --- | --- |
| `downloads_start` | Bắt đầu tải file qua Chrome Download Manager với cookie/session hiện tại |
| `downloads_list` | Liệt kê các lượt tải gần đây và trạng thái |

</details>

---

## Cấu trúc thư mục

```text
chrome-devkits/
├── .github/
│   ├── ISSUE_TEMPLATE/
│   ├── PULL_REQUEST_TEMPLATE.md
│   └── workflows/ci.yml
├── icons/                     # Icon của Chrome Extension (16, 32, 48, 128)
├── mcp-server/
│   ├── test/bridge.test.js    # Integration & unit tests (node:test)
│   ├── bridge.js              # Local HTTP / Streamable HTTP MCP / WebSocket Bridge
│   ├── index.js               # Stdio MCP entrypoint (auto-spawns bridge.js)
│   ├── install-native-host.js # Cài đặt Native Messaging Host trên Windows
│   ├── native-host.js         # Native Messaging launcher cho nút Start/Stop Server
│   ├── tools.js               # Định nghĩa 31 MCP tools bằng Zod schema
│   ├── package.json
│   └── README.md
├── src/
│   ├── background.js          # MV3 Service Worker, WebSocket client & CDP handlers
│   ├── cookies-codec.js       # Bộ encode/decode Netscape, JSON, Header, cURL
│   ├── domain.js              # Chuẩn hóa và tách root domain
│   ├── jwt.js                 # Quét và giải mã JWT
│   ├── popup.js               # Logic giao diện popup Extension
│   └── settings.js            # Quản lý cấu hình & token mặc định
├── manifest.json              # Chrome Extension Manifest V3
├── popup.html                 # Giao diện popup Extension
├── popup.css                  # Styling & 3 theme (Midnight, Aurora, Crisp Light)
├── CONTRIBUTING.md
├── LICENSE
└── README.md
```

---

## Kiểm thử

Chạy bộ test trong thư mục `mcp-server/`:

```bash
cd mcp-server
npm test
```

GitHub Actions (`.github/workflows/ci.yml`) tự động chạy `npm test` trên cả `ubuntu-latest` và `windows-latest` với Node.js 20 và 22.

---

## Giấy phép

Phát hành theo giấy phép [MIT](LICENSE).
