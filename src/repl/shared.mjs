// A worker owns no native connection. A call has its own identity even when a session
// restarts or the same session has another script in line.
import { AsyncLocalStorage } from "node:async_hooks";
import { calls } from "../call-context.mjs";
import { SkyError } from "../errors.mjs";

const operations = new AsyncLocalStorage();

// FIFO per resource. A stopped waiter never enters the critical section. Acquire
// multiple apps in a fixed order (a drag can land in two), then the clipboard.
class Queues {
  tails = new Map();

  async take(key, op) {
    const before = this.tails.get(key);
    let release;
    const done = new Promise((resolve) => { release = resolve; });
    this.tails.set(key, done);
    if (before) await before;
    op.release.push(() => {
      if (this.tails.get(key) === done) this.tails.delete(key);
      release();
    });
    op.sky.refuseStopped();
  }
}

/** `letScreenGo(call, keys)`: the call that held the screen is over; `keys`: it held it for the person's keyboard alone, which is given back. */
export function sharedResources({ letScreenGo } = {}) {
  const queues = new Queues();
  // A driver publishes the latest element table per app, across every caller.
  const published = new Map();
  // The call that has the screen, for its whole length (`cua.screen`) or while an attached app needs the person's keyboard.
  let screen = null;
  let inputs = 0;
  let releasing = null;
  let releaseDue = false;

  async function releaseKeys(sky) {
    if (inputs) {
      releaseDue = true;
      return;
    }
    if (!releasing) {
      releaseDue = false;
      releasing = Promise.resolve().then(() => sky.backend.releaseKeys?.()).finally(() => { releasing = null; });
    }
    await releasing;
  }

  function takeScreen(call) {
    if (screen && screen.call !== call) {
      const label = screen.call.session ? JSON.stringify(screen.call.session) : "(unnamed)";
      throw new SkyError("screen_busy", "Session " + label + " is using the screen. Try again later.");
    }
    screen ??= { call, whole: false, keys: 0 };
  }

  return {
    /** An attached app needs the person's keyboard: the screen is this call's until the returned function is called. */
    keyboard(call) {
      takeScreen(call);
      const mine = screen;
      mine.keys += 1;
      return () => {
        mine.keys -= 1;
        if (screen !== mine || mine.whole || mine.keys > 0) return;
        screen = null;
        letScreenGo?.(call, true);
      };
    },

    async dispatch(sky, name, args, invoke) {
      const call = calls.getStore();
      sky.refuseStopped();
      if (name === "screen") {
        takeScreen(call);
        screen.whole = true;
      }
      const op = { call, sky, name, method: args.method, release: [], apps: [],
        element: [args.payload?.target, args.payload?.from, args.payload?.to].some(Number.isInteger) };
      try {
        const reply = await operations.run(op, invoke);
        // A failed or interrupted read must not bless the previous owner's element table.
        if (op.read && !call.stopped) {
          for (const id of op.apps) published.set(id, call.owner);
        }
        return reply;
      } finally {
        if (op.writing) {
          inputs--;
          if (!inputs && releaseDue) await releaseKeys(sky).catch(() => {});
          op.done();
          call.writes.delete(op.writing);
        }
        for (const release of op.release.reverse()) release();
      }
    },

    // Called after the normal approval and off-limits checks, before reading or
    // touching an app. One typeText(element) owns both the click and the typing.
    async use(apps, kind) {
      const op = operations.getStore();
      const { sky, call } = op;
      const ids = [...new Set(apps.filter(Boolean).map(String))].sort();
      if (op.acquired) {
        if (ids.some((id) => !op.apps.includes(id))) throw new Error("The app changed. Read it again.");
        return;
      }
      op.acquired = true;
      op.apps = ids;
      for (const id of ids) await queues.take("app:" + id, op);
      const foreground = op.name === "screen";
      const writing = kind === "act" || kind === "menu";
      op.read = kind === "read" || (kind === "picture" && sky.backend.platform !== "macos");
      for (const id of ids) {
        const previous = published.get(id);
        if (previous && previous !== call.owner) {
          if (writing && (!foreground || op.element)) {
            throw new SkyError("app_changed", "Another session used this app. Read it again before acting.");
          }
          sky.previousTextRead.delete(id);
          sky.trees.delete(id);
          sky.clickedFocus.delete(id);
          // With no previous list left to compare, a changed target cannot be
          // distinguished from the one this session last saw stay still.
          sky.unanswered.delete(id);
        }
        if (op.read) published.set(id, Symbol("incomplete read"));
        else if (writing) published.set(id, call.owner);
      }
      if (!writing) return;
      if (["paste", "pressKey", "press_key"].includes(op.method)) await queues.take("clipboard", op);
      while (releasing) await releasing.catch(() => {});
      sky.refuseStopped();
      inputs++;
      if (kind !== "menu") call.usedInput = true;
      op.writing = new Promise((resolve) => { op.done = resolve; });
      call.writes.add(op.writing);
    },

    async finish(sky, call) {
      try {
        if (call) await Promise.allSettled([...call.writes]);
        // The native release is global. Never send it in the middle of another
        // session's input. A JS-only bot has no keys to release and needs no driver.
        try {
          if (call?.usedInput || !call?.session) await releaseKeys(sky);
        } finally {
          await sky.turnEnded({ hook_event_name: "js_call_end" }, { releaseKeys: false });
          sky.turnEvents.length = 0;
        }
      } finally {
        if (call && screen?.call === call) {
          screen = null;
          letScreenGo?.(call);
        }
      }
    },
  };
}
