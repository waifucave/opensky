// Manual only. First read "One ordinary press" in background-click.md. No socket retries.
import { setTimeout as pause } from "node:timers/promises";
import { DriverClient } from "../../src/backends/driver-client.mjs";
import { isOffLimits } from "../../src/app-rules.mjs";

const [helper, query, ...args] = process.argv.slice(2);
const [pid, id, width, height, dx, dy] = args.map(Number);
function requireSafe(ok) {
  if (!ok) throw Error("Probe conditions not met. Stop and inspect the app.");
}
requireSafe(process.platform === "darwin" && process.env.OWNER_APPROVED_ONE_TEST_PAD === "yes"
  && helper?.endsWith("/Contents/MacOS/opensky-helper") && /^com\.bluestacks\./i.test(query)
  && args.length === 6 && args.every(x => Number.isSafeInteger(+x) && +x > 0)
  && dx >= 20 && dy >= 60 && dx < width - 20 && dy < height - 20);

const client = new DriverClient(helper, [], { env: { OPENSKY_TRACE: "1", OPENSKY_TRACE_FILE: "" } });
const ask = client.request.bind(client);
const front = async () => (await ask("screen_info")).front;
try {
  const grant = await ask("ping", { prompt: false });
  requireSafe(grant.accessibility && grant.screenRecording);
  const login = await ask("app_lock");
  requireSafe(login.locked === false && login.stamp);
  const previous = await front();
  requireSafe(previous?.pid && previous.pid !== pid && !isOffLimits(previous));
  const pointer = await ask("cursor");
  await pause(1100); // Let the Return that started this script age out.
  const { app, now, windows } = await ask("screen_window", { pid, window: id, front: false });
  requireSafe(app?.id === query && app.pid === pid && !isOffLimits(app)
    && /^BlueStacks( Air)?$/i.test(app.displayName)
    && windows.some(w => w.id === id && w.state === "open")
    && now?.front === false && now.width === width && now.height === height && now.parts.length === 0
    && !now.above.some(w => w.prompt || w.app?.pid === pid));
  const windowRef = { pid, id, width, height, sheet: "", screenX: now.x, screenY: now.y };
  const still = await ask("cursor");
  requireSafe(pointer.X === still.X && pointer.Y === still.Y && (await front())?.pid === previous.pid
    && (await ask("person_idle")).seconds >= 1
    && (await ask("typing_pause", { pid })).ms === 0);
  console.log({ pid, window: id, windowPoint: [dx, dy], button: "left", count: 1 });
  await ask("click", { query, windowRef, openStamp: login.stamp, x: now.x + dx, y: now.y + dy,
    button: "left", count: 1, duration: 0, look: false });
  await pause(1200);
  const after = await ask("cursor");
  const sameFront = (await front())?.pid === previous.pid;
  const samePointer = pointer.X === after.X && pointer.Y === after.Y;
  console.log({ sameFront, samePointer, restoredByHelper: client.stderr.includes(" keepBehind ") });
  requireSafe(sameFront && samePointer);
} finally {
  // Print only the driver's address records. No record can mean AX took the request.
  console.log("Mouse events addressed", client.stderr.match(/address type=[12] wid=\d+ at=\([-\d., ]+\) nsWindow=-?\d+/g) ?? []);
  await client.close();
}
