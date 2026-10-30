# Install the Codex plugin

Codex reads a marketplace manifest at `.agents/plugins/marketplace.json` and copies only the plugin directory into its cache. Generate that marketplace, then add it:

```sh
node scripts/bundle-codex-plugin.mjs
codex plugin marketplace add ./build/codex-marketplace
codex plugin add opensky@opensky
```

`scripts/bundle-codex-plugin.mjs` writes `build/codex-marketplace/`. The manifest is `build/codex-marketplace/.agents/plugins/marketplace.json` and its local plugin path is `./opensky`, which stays inside that directory. `build/codex-marketplace/opensky/` contains `launch.mjs`, the plugin manifest, and `runtime/` (a copy of `src/` plus `drivers/macos/SkyDriver.swift`).

`.mcp.json` starts the server with `${PLUGIN_ROOT}/launch.mjs` and sets `cwd` to `${PLUGIN_ROOT}`, so a Codex session can use any working directory. On macOS, `launch.mjs` compiles the Swift helper the first time the server starts. If the browser backend is enabled, the same launch installs the runtime's Playwright dependency when it is not already present. `build/` is gitignored.
