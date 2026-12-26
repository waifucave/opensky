// The person was using an app when an act came for it. This looks now and then whether they have stopped, and says so once
// for each session that waits. One look answers for all of them: the mouse and the keyboard are one person's.

/** How long their hands must have been still. */
export const FREE_AFTER_S = 3;
const LOOK_MS = 1_500;
/** After this long the session is told anyway, so that it never waits for good. */
const LONGEST_MS = 2 * 60 * 60 * 1000;

export function createFreeWatch({ idle, tell, lookMs = LOOK_MS, longestMs = LONGEST_MS, now = Date.now }) {
  const waiting = new Map(); // session -> { id, name, session, since }
  let timer = null;

  function next() {
    if (timer || !waiting.size) return;
    timer = setTimeout(look, lookMs);
    timer.unref?.();
  }

  async function look() {
    let seconds = null;
    // Where the system can't say, or the driver is gone, the session is told: its next act finds out.
    try { seconds = await idle(); } catch { seconds = null; }
    timer = null;
    for (const [session, who] of [...waiting]) {
      if (typeof seconds === "number" && seconds < FREE_AFTER_S && now() - who.since < longestMs) continue;
      waiting.delete(session);
      tell(who);
    }
    next();
  }

  return {
    /** `who`: { id, name, session }. A session waits for one app at a time, the last one it was kept from. */
    start(who) {
      waiting.set(who.session, { id: who.id, name: who.name, session: who.session, since: now() });
      next();
    },
    /** The session got through to `id` by itself: the agent has nothing to hear, the host that it no longer waits. */
    stop(session, id) {
      const who = waiting.get(session);
      if (!who || who.id !== id) return;
      waiting.delete(session);
      tell({ ...who, through: true });
    },
    close() { waiting.clear(); clearTimeout(timer); timer = null; },
  };
}
