// Talks to a running helper over its socket and prints what it saw. Used by CI and by hand.
//   node scripts/helper-socket-check.mjs <socket> [--probe]   (--probe also prints list_apps count; no app is touched)
// Only ping with prompt:false, list_apps, app_icon and main_actor_ping are sent: nothing launches, reads or draws.
import assert from "node:assert/strict";
import { SocketClient } from "../src/backends/driver-client.mjs";

const socketPath = process.argv[2];
const probe = process.argv.includes("--probe");
if (!socketPath) {
  console.error("usage: helper-socket-check.mjs <socket> [--probe]");
  process.exit(1);
}

async function once(label) {
  const client = new SocketClient({ socketPath, launchWaitMs: 0 });
  try {
    const ping = await client.request("ping", { prompt: false }, 10000);
    assert.equal(ping.platform, "macos");
    console.log(`${label}: ping ok=true accessibility=${ping.accessibility === true} screenRecording=${ping.screenRecording === true}`);
    if (probe) {
      if (label === "first connection" && process.argv.includes("--measure-queue")) {
        const { measureDriverQueue } = await import("../bench/driver-queue.mjs");
        await measureDriverQueue("macos ping", () => client.request("list_apps", { runningOnly: true }), () => client.request("ping", { prompt: false }));
      }
      const main = await client.request("main_actor_ping", {}, 10000);
      console.log(`${label}: main_actor_ping ok=${main.ok === true} main=${main.main === true}`);
      const apps = await client.request("list_apps", { runningOnly: true }, 20000);
      console.log(`${label}: list_apps count>0=${Array.isArray(apps.apps) && apps.apps.length > 0}`);
      const { png } = await client.request("app_icon", { query: "com.apple.finder" }, 20000);
      const bytes = Buffer.from(png ?? "", "base64");
      console.log(`${label}: app_icon png=${bytes.subarray(1, 4).toString() === "PNG"} side=${bytes.length > 24 ? bytes.readUInt32BE(16) : 0} small=${bytes.length > 0 && bytes.length < 48 * 1024}`);
      console.log(`${label}: app_icon of no app=${(await client.request("app_icon", { query: "com.example.no-such-app" }, 20000)).png}`);
    }
  } finally {
    await client.close();
  }
}

await once("first connection");
await once("second connection");
