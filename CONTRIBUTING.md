# Contributing to Chrome DevKit

Cảm ơn bạn đã quan tâm và đóng góp cho **Chrome DevKit**!

## Thiết lập môi trường phát triển

1. Fork và clone repository:
   ```bash
   git clone git@github.com:nmtuan2007/chrome-devkits.git
   cd chrome-devkits
   ```

2. Cài đặt dependencies cho MCP Server:
   ```bash
   cd mcp-server
   npm install
   ```

3. Load Extension vào Chrome/Edge/Brave:
   - Mở `chrome://extensions`
   - Bật **Developer mode**
   - Chọn **Load unpacked** và trỏ tới thư mục gốc của repository

## Chạy kiểm thử

Từ thư mục `mcp-server/`:

```bash
npm test
```

## Quy chuẩn đóng góp

- Giữ thay đổi gọn gàng, đúng phạm vi; không commit `node_modules/`, `.token`, hoặc các file cấu hình sinh tự động cho máy cá nhân (`mcp-server/native-host.cmd`, `mcp-server/com.chromedevkit.bridge.json`).
- Sử dụng Conventional Commits khi viết commit message (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, `refactor:`).
- Nếu thêm hoặc sửa MCP tool trong `mcp-server/tools.js` hoặc handler trong `src/background.js`, hãy cập nhật test và `README.md` tương ứng.
