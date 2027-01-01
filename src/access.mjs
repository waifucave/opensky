// Permission to use an app, or the person's own mouse and keyboard ("foreground"), asked of the host.
//
// OpenSky draws no window and keeps no answers. Before every call that reaches an app it asks the host,
// and the host answers at once when it already knows: so an answer changed in the host's settings counts
// from the next call on, and there is one list of answers, the host's.
//
// The interface (version 1), over MCP:
// - The host declares `capabilities.experimental["opensky/access"] = { version: 1 }` when it connects.
//   Without that OpenSky asks nothing, as before.
// - OpenSky answers under the same name in its own capabilities: { version: 1, modules: true or false }. Only then may
//   the host take it that every app is asked for. `modules` says whether js has imports and fetch (repl/moss.mjs).
//   Optional `locked: true` beside `modules` says the Mac supports the limited app operations below.
//   A host that handles the pill's Stop declares `stopped: true`. OpenSky confirms it beside `modules` where that sign is available.
// - OpenSky sends `elicitation/create` with a request under `_meta["opensky/access"]`:
//     kind     "app" or "foreground"
//     id       the app's one identifier on this system (a bundle id on a Mac), however the caller spelled
//              it; "foreground" for the mouse and keyboard
//     name     the name to show
//     system   "mac", "windows" or "linux"
//     action   what the call is about to do, such as "get_app_state" or "click". Not a fixed list: a new one comes under the kind and id it belongs to,
//              and acts unless it is one of READ_ACTIONS. "attach_window" (cua.screen.attach) is foreground's: it brings an app's window forward and
//              may move it. It is asked first with the app and then with `app: null`, under the one id "foreground", so one answer covers both
//     locked   true only for an app read/open or a press in its menus while the Mac is locked
//     session  the calling session, as the host named it in the call's `_meta["moss/session"]`, or null
//     note     only when there is one: a line to show with the question, such as "This app can run commands."
//     app      foreground only: { id, name } of the app the act would land in, or null when it is unknown
//     also     only for a browser: the ids of the other ways to the same browser. The person's own browser is one thing to
//              them, so a refusal of any of these is a refusal of this one too. An "always" of one is not a yes to another.
// - A host that can do more says so where it declares the interface, and is only then sent these, in the same way:
//     blocked: true  `kind: "blocked"`: a browser of the person's that can't be used now. `why` is "refused", "permissions",
//                    "reopen" (it has to be closed and opened once before it can be read) or "unavailable". The host shows what the person can do about it, MOSS's own browser among it, and answers
//                    `accept` (they chose MOSS's browser), `decline` (nothing is shown, or they want none of it) or `cancel`
//                    (it is shown; the host tells the session what they chose).
//     busy: true     `kind: "busy"`: the person is using this app themselves. The host answers `accept` when it will tell the
//                    session. When they have stopped, OpenSky sends the notification `notifications/opensky/free` with
//                    { version, id, name, session } under the same name in `_meta`.
//     aside: true    `kind: "aside"`: the host may keep a small window of its own above the others while the screen is used, and is asked about it before a
//                    picture of the whole screen, and before an act whose place on the screen belongs to the host's own windows: `points` holds that place
//                    then ([x, y] on the desktop, two for a drag). The host moves the small window off those points and answers `accept`, with its window
//                    number as `content.window` where a picture leaves it out by that (a Mac); `decline` when it has none. What is off limits stays so:
//                    an act that would still land in a window of the host's is refused.
//     question: true `kind: "question"`: a session wants an open question of the system answered (system-question.mjs; a Mac). `question` is what the driver read:
//                    { id, pid, program, words, buttons }, `wants` the button the session needs and `why` its reason, in its own words. Asked only for a
//                    call the host marks with `_meta["moss/questions"]: true`. The host answers `accept` with `content.say`, what the session is told (it
//                    asked the person, or won't), or with `content.press: true` where the person lets this session answer such questions: the button is then
//                    pressed once, if the question still is the one that was read. `decline`: it stays the person's, in the usual words.
//                    For the person's answer the host sends the request `opensky/question` { question, button }: { end } is "pressed", "stands" (pressed
//                    once, and the system took no press from a program), "gone", "changed", "covered" or "locked". Without `button` nothing is pressed and
//                    { there } says whether that very question still is open. OpenSky says `question: true` beside `modules` where it can.
//     look: true     the host hears what a session just looked at or did, in the notification `notifications/opensky/look` with
//                    { version, kind: "look", session, app, title, display, pointer, image } under the same name in `_meta` (look.mjs):
//                    the app and its window's title, or the number of the display when it is the whole screen; where the session's
//                    own pointer is, as parts of the picture's width and height; and the picture in base64 when one was taken.
//                    What isn't known is left out. It comes after the script has its answer, at most once a second for a session.
// - The host may ask back for the app's icon with the request `opensky/icon` { id }: { png } is a small PNG in base64,
//   or null where the system gives none (the mouse and keyboard, the person's own browser, an app that is gone).
// - The host answers `accept`, `decline`, or `cancel` for "no answer yet" (its card stays open).
//
// What the host keeps, per session where it says so:
// - always: every session, until it is changed in settings.  - session: this session.
// - once: this session, until the turn it was asked in ends. - refuse: kept and shown in settings.
// - While a card for the same session and id is open, a repeated request shows no second card.
// - At a read-only level every action but the reads (READ_ACTIONS) is declined, whatever was answered before.
// - A refusal of one of `also` is a refusal of the thing asked for.
// - Foreground: an app the person refused stays refused; an app that is already allowed needs no
//   foreground card of its own; anything else has the foreground answer, one row in the same list.

export const ACCESS_META = "opensky/access";
export const ACCESS_VERSION = 1;
export const ICON_REQUEST = "opensky/icon";
export const KIND_APP = "app";
export const KIND_FOREGROUND = "foreground";
export const KIND_BLOCKED = "blocked";
export const KIND_BUSY = "busy";
export const KIND_ASIDE = "aside";
export const KIND_QUESTION = "question";
/** The host's request about a question of the system it was asked about: a press of one button, or only whether it still is there. */
export const QUESTION_REQUEST = "opensky/question";
/** On a call of a session that may ask for the answer to such a question. */
export const QUESTIONS_META = "moss/questions";
export const FREE_NOTICE = "notifications/opensky/free";
export const FOREGROUND_ID = "foreground";
export const FOREGROUND_NAME = "your mouse and keyboard";
/** The person's own browser, reached through its extension, is one row like an app. MOSS's built-in browser is not asked for here. */
export const EXTENSION_BROWSER_ID = "browser-extension";
export const EXTENSION_BROWSER_NAME = "your own browser";

/** The actions that only look. Everything else acts. */
export const READ_ACTIONS = ["get_app_state", "get_screen_state", "get_screenshot"];

/** How long one call waits for a person before it ends with "no answer yet". */
export const ANSWER_WAIT_MS = 45_000;

const MAX_TEXT = 512;

function short(value) {
  return String(value ?? "").slice(0, MAX_TEXT);
}

export function hostAsksForAccess(capabilities) {
  const declared = capabilities?.experimental?.[ACCESS_META];
  return declared != null && typeof declared === "object" && declared.version === ACCESS_VERSION;
}

/** The notification that the person's browser is connected through its extension, or no longer. */
export const CONNECTED_NOTICE = "notifications/opensky/browser";
/** The host's request that opens the door for that extension, once the person connected their browser, or closes it: { open }. */
export const CONNECT_REQUEST = "opensky/browser";

/** Which of the further kinds this host takes, and whether it hears of the connection to the person's browser. */
export function hostTakes(capabilities) {
  const declared = hostAsksForAccess(capabilities) ? capabilities.experimental[ACCESS_META] : {};
  return { [KIND_BLOCKED]: declared.blocked === true, [KIND_BUSY]: declared.busy === true, [KIND_ASIDE]: declared.aside === true, [KIND_QUESTION]: declared.question === true, connect: declared.connect === true, stopped: declared.stopped === true, look: declared.look === true };
}

export function accessRequest({ kind, id, name, system, action, session, app, note, also, why, points, locked, question, wants }) {
  const request = {
    version: ACCESS_VERSION,
    kind,
    id: short(id),
    name: short(name || id),
    system: short(system),
    action: short(action),
    session: typeof session === "string" && session ? session : null,
  };
  if (note) request.note = short(note);
  if (also?.length) request.also = also.map(short);
  if (why) request.why = short(why);
  if (question) Object.assign(request, { question, wants: short(wants) });
  if (points?.length) request.points = points.map(([x, y]) => [Math.round(x), Math.round(y)]);
  if (locked === true && kind === KIND_APP && system === "mac") request.locked = true;
  if (kind === KIND_FOREGROUND) request.app = app?.id ? { id: short(app.id), name: short(app.name || app.id) } : null;
  return request;
}

export function accessElicitation(request) {
  return {
    mode: "form",
    message: request.kind === KIND_BLOCKED ? `"${request.name}" can't be used right now.`
      : request.kind === KIND_BUSY ? `You are using "${request.name}".`
        : request.kind === KIND_QUESTION ? "A question of the system waits for your answer."
        : request.kind === KIND_ASIDE ? "Is a small window of yours on the screen?"
        : request.kind === KIND_FOREGROUND ? "Allow your mouse and keyboard to be used?" : `Allow "${request.name}" to be used?`,
    requestedSchema: { type: "object", properties: {} },
    _meta: { [ACCESS_META]: request },
  };
}

/** The host's reply as one of "allow", "refuse" or "later". Anything that is not a clear yes or no is "later". */
export function accessAnswer(response) {
  const action = response?.result?.action;
  if (action === "accept") return "allow";
  if (action === "decline") return "refuse";
  return "later";
}

/** The host's reply about its small window: whether it has one, now off the points asked about, and the number a picture leaves it out by. */
export function asideAnswer(response) {
  if (response?.result?.action !== "accept") return { there: false, window: null };
  const window = response.result.content?.window;
  return { there: true, window: Number.isSafeInteger(window) && window > 0 ? window : null };
}

/** The host's reply about a question of the system: pressed by the session itself, what the session is told, or neither: it stays the person's. */
export function questionAnswer(response) {
  const content = response?.result?.action === "accept" ? response.result.content : null;
  return { press: content?.press === true, say: typeof content?.say === "string" && content.say ? content.say : null };
}

function subject(request) {
  if (request.kind === KIND_FOREGROUND) {
    return request.app ? `the person's mouse and keyboard in "${request.app.name}"` : "the person's mouse and keyboard";
  }
  return `"${request.name}"`;
}

/** What the caller is told when a browser of the person's can't be used and the host took that up. */
export function blockedText(answer, name) {
  return answer === "allow"
    ? `The person chose MOSS's own browser instead of "${name}": go on there with \`cua.browsers.get("builtin")\`. Nothing was done in "${name}".`
    : `"${name}" can't be used right now, and nothing was done. The person sees in the conversation what they can choose, so give them no steps: say in one line that you wait for their choice, then do something else or end the turn. A message tells you what they chose.`;
}

export const busyText = (name) =>
  `The person is using ${name} right now, and nothing was done. Tell them in one line that you go on when they stop, then do something else or end the turn. A message tells you when they have stopped.`;

export function accessError(answer, request) {
  const text = answer === "refuse"
    ? `The person does not allow you to use ${subject(request)}. Nothing was done. Go on without it, or tell them; they can change this in settings.`
    : `The person has not answered yet whether you may use ${subject(request)}. Nothing was done. Their answer counts from when they give it: do something else, and run this again then.`;
  const error = new Error(text);
  error.code = answer === "refuse" ? "access_refused" : "access_pending";
  return error;
}

/**
 * Asks the host, with the cell's clock stopped while it waits. The same action on the same thing by the same
 * session shares one question. `ask(request)` returns "allow", "refuse" or "later"; `onWait()` is called when a
 * wait begins and returns what to call when it ends.
 */
export function createAccess({ ask, waitMs = ANSWER_WAIT_MS, onWait }) {
  const open = new Map();
  async function put(request) {
    let timer = null;
    const done = onWait?.();
    try {
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve("later"), waitMs); });
      return await Promise.race([Promise.resolve(ask(request)).catch(() => "later"), late]);
    } finally {
      clearTimeout(timer);
      done?.();
    }
  }
  return {
    /** One of the two further kinds: "allow", "refuse" or "later". */
    say: (fields) => put(accessRequest(fields)),
    async need(fields) {
      const request = accessRequest(fields);
      const key = JSON.stringify([request.session, request.kind, request.id, request.app?.id ?? null, request.action, request.locked === true]);
      if (!open.has(key)) open.set(key, put(request).finally(() => open.delete(key)));
      const answer = await open.get(key);
      if (answer !== "allow") throw accessError(answer === "refuse" ? "refuse" : "later", request);
      return request;
    },
  };
}

/**
 * A host in memory, for tests and as the reference for what a host keeps. `person(request)` is the card: it
 * returns "always", "session", "once", "refuse" or "later". `cards` holds every card shown.
 */
export function createMemoryAccessHost(person = () => "later", { readOnly = () => false } = {}) {
  const rows = new Map(); // id -> { kind, name, answer: "always" | "refuse" | "ask" }, the list in settings
  const session = new Map(); // session -> Set of ids allowed for the session
  const once = new Map(); // session -> Set of ids allowed until the turn ends
  const cards = [];
  const showing = new Map(); // the card open now for a session and id
  const held = (map, key, id) => map.get(key)?.has(id) === true;
  const hold = (map, key, id) => { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(id); };

  function known(who, id, also = []) {
    const answer = rows.get(id)?.answer;
    if (answer === "refuse" || also.some((other) => rows.get(other)?.answer === "refuse")) return "refuse";
    if (answer === "always" || held(session, who, id) || held(once, who, id)) return "allow";
    return null;
  }

  return {
    cards,
    rows: () => [...rows].map(([id, row]) => ({ id, ...row })),
    /** The list in settings: "always", "refuse" or "ask". */
    set(id, answer) {
      rows.set(id, { kind: id === FOREGROUND_ID ? KIND_FOREGROUND : KIND_APP, name: id, ...rows.get(id), answer });
      if (answer !== "always") for (const map of [session, once]) for (const ids of map.values()) ids.delete(id);
    },
    endTurn(who) { once.delete(who); },
    endSession(who) { once.delete(who); session.delete(who); },
    async ask(request) {
      const who = request.session;
      if (readOnly(who) && !READ_ACTIONS.includes(request.action)) return "refuse";
      if (request.kind === KIND_FOREGROUND && request.app) {
        const app = known(who, request.app.id, request.also);
        if (app) return app;
      }
      const answered = known(who, request.id, request.app ? [] : request.also);
      if (answered) return answered;
      const place = JSON.stringify([who, request.id]);
      if (!showing.has(place)) {
        cards.push(request);
        showing.set(place, Promise.resolve(person(request)).finally(() => showing.delete(place)));
      }
      const choice = await showing.get(place);
      if (!["always", "session", "once", "refuse"].includes(choice)) return "later";
      rows.set(request.id, { kind: request.kind, name: request.name, answer: choice === "always" || choice === "refuse" ? choice : "ask" });
      if (choice === "session") hold(session, who, request.id);
      if (choice === "once") hold(once, who, request.id);
      return choice === "refuse" ? "refuse" : "allow";
    },
  };
}
