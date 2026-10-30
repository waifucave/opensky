# Install the Codex plugin

Codex copies only the plugin directory into its cache. The runtime is not stored in git. Generate it, then point Codex at that build:

```sh
node scripts/bundle-codex-plugin.mjs
codex plugin marketplace add ./plugins
codex plugin add opensky@opensky
```

`scripts/bundle-codex-plugin.mjs` writes `build/codex-plugin`. That directory contains `launch.mjs`, the plugin manifest, and `runtime/` (a copy of `src/` plus `drivers/macos/SkyDriver.swift`). `plugins/marketplace.json` points at `../build/codex-plugin`.

On macOS, `launch.mjs` compiles the Swift helper to `runtime/drivers/macos/opensky-sky-driver` the first time the server starts, if that binary is not already there. `build/` is gitignored.
