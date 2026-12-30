import { randomUUID } from "node:crypto";
import path from "node:path";
import { Sky } from "../sky.mjs";
import { browserConnections, createReplSession } from "./session.mjs";
import { sharedResources } from "./shared.mjs";

export const SESSION_IDLE_MS = 15 * 60_000;

function sessionKey(value) {
  return typeof value === "string" && value ? value : null;
}

function sessionSky(root, key) {
  if (key === null) return root;
  const sky = new Sky(root.backend, {
    now: root.now, sleep: root.sleep, preapproved: root.preapproved, forceScreenshotError: root.forceScreenshotError,
    captureRoot: path.join(root.fixedShotDir ?? root.captureRoot, randomUUID()),
  });
  // Keep the host's current policy and per-session picture maps. Nothing about
  // app resolution, current calls, clipboard recovery or the last tree is shared.
  Object.defineProperty(sky, "policyHook", { get: () => root.policyHook });
  sky.screenViews = root.screenViews;
  sky.windowsLeaving = root.windowsLeaving;
  return sky;
}

export function createMossSessions(root, options) {
  const sessions = new Map();
  const resources = sharedResources({ letScreenGo: options.letScreenGo });
  const browsers = browserConnections(options);
  let tabSeq = 0;
  let closing = false;
  const idleMs = options.idleMs ?? SESSION_IDLE_MS;

  function open(key) {
    const sky = sessionSky(root, key);
    const settings = Object.create(options);
    Object.assign(settings, {
      resources, openBrowser: browsers.open, nextTabId: () => "tab-" + ++tabSeq,
      afterCell: (call) => resources.finish(sky, call),
    });
    const entry = { sky, waiting: 0, timer: null };
    // Publish the start promise before awaiting it. Simultaneous first calls must
    // enter the very same queue, including js_reset.
    entry.ready = createReplSession(sky, settings).catch((error) => {
      if (sessions.get(key) === entry) sessions.delete(key);
      throw error;
    });
    sessions.set(key, entry);
    return entry;
  }

  async function use(key, fn) {
    if (closing) throw new Error("OpenSky is closing.");
    const entry = sessions.get(key) ?? open(key);
    clearTimeout(entry.timer);
    entry.waiting++;
    try {
      return await fn(await entry.ready);
    } finally {
      if (!--entry.waiting && !closing && sessions.get(key) === entry) {
        entry.timer = setTimeout(() => {
          if (sessions.get(key) !== entry || entry.waiting) return;
          sessions.delete(key);
          entry.sky.endScreen(key, "session idle");
          entry.sky.resetSession(key);
          void entry.ready.then((session) => session.close()).catch(() => {});
        }, idleMs);
        entry.timer.unref?.();
      }
    }
  }

  return {
    get size() { return sessions.size; },
    actingCount(key) { return sessions.get(sessionKey(key))?.sky.acting.size ?? 0; },
    eval(code, args) {
      return use(sessionKey(args.meta?.["moss/session"]), (session) => session.eval(code, args));
    },
    reset(id, signal) {
      const key = sessionKey(id);
      return use(key, (session) => session.reset(key, signal));
    },
    endScreen(id) {
      // An already-retired named session owns no pointer. Falling back to
      // the root here would also hide the unnamed caller's pointer.
      const owner = sessions.get(id)?.sky ?? (id === null ? root : null);
      owner?.endScreen(id);
    },
    async close() {
      closing = true;
      const all = [...sessions.values()];
      sessions.clear();
      for (const entry of all) clearTimeout(entry.timer);
      await Promise.allSettled(all.map(async (entry) => (await entry.ready).close()));
      await root.endWindows();
      await browsers.close();
    },
  };
}
