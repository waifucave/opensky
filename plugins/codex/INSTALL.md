# Install the Codex plugin

Codex copies only this folder into its plugin cache. The runtime and the Mac driver source are vendored under `runtime/`, so the copy can start without the rest of the repo.

From a checkout:

```sh
node scripts/bundle-codex-plugin.mjs
codex plugin marketplace add ./plugins
codex plugin add opensky@opensky
```

`bundle-codex-plugin.mjs` refreshes `plugins/codex/runtime` from `src/` and `drivers/macos/SkyDriver.swift`. On macOS, `launch.mjs` compiles that Swift file to `runtime/drivers/macos/opensky-sky-driver` the first time the server starts, if the binary is not already there.

The marketplace file is `plugins/marketplace.json`. It points at `./codex`.
