# Contributing to Chrome DevKit

Thank you for your interest in contributing to **Chrome DevKit**!

## Development Setup

1. Fork and clone the repository:
   ```bash
   git clone git@github.com:nmtuan2007/chrome-devkits.git
   cd chrome-devkits
   ```

2. Install MCP server dependencies:
   ```bash
   cd mcp-server
   npm install
   ```

3. Load the extension in Chrome/Edge/Brave:
   - Open `chrome://extensions`
   - Enable **Developer mode**
   - Click **Load unpacked** and select the repository root directory

## Running Tests

From `mcp-server/`:

```bash
npm test
```

## Contribution Guidelines

- Keep changes focused and minimal; never commit `node_modules/`, `.token`, or machine-specific generated files (`mcp-server/native-host.cmd`, `mcp-server/com.chromedevkit.bridge.json`).
- Follow Conventional Commits for commit messages (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, `refactor:`).
- When adding or modifying MCP tools in `mcp-server/tools.js` or handlers in `src/background.js`, update the test suite and `README.md` accordingly.
