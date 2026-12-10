# Install the Codex plugin

Codex reads a marketplace manifest at `.agents/plugins/marketplace.json` and copies only the plugin directory into its cache. Generate that marketplace, then add it:

```sh
node scripts/bundle-codex-plugin.mjs
codex plugin marketplace add ./build/codex-marketplace
codex plugin add opensky@opensky
```

`scripts/bundle-codex-plugin.mjs` writes `build/codex-marketplace/`. The manifest is `build/codex-marketplace/.agents/plugins/marketplace.json` and its local plugin path is `./opensky`, which stays inside that directory. `build/codex-marketplace/opensky/` contains `launch.mjs`, the plugin manifest, and `runtime/` (a copy of `src/`, `drivers/macos/SkyDriver.swift`, and, when the install can reach the registry, Playwright's `node_modules`).

`.mcp.json` starts the server with `./launch.mjs` and `cwd` set to `.`. This Codex resolves that working directory to the plugin root, so a session can use any `--cd`. `plugin.json` points `mcpServers` at `./.mcp.json`. On macOS, `launch.mjs` compiles the Swift helper the first time the server starts. Playwright is installed at launch only when `CUA_REPL_ENABLED_SURFACES` includes `browser` and the bundle does not already contain it. That install uses a temporary npm cache outside the plugin and sends npm's output to stderr, not the MCP channel. `build/` is gitignored.
