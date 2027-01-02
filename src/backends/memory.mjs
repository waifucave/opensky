import { SkyError } from "../errors.mjs";
import { solidPng } from "../png.mjs";
import { sameDisplay } from "../screen-view.mjs";
import { canonicalAction } from "../tree.mjs";

/** One pixel: what the in-memory apps have for an icon. */
export const MEMORY_ICON = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function windowOf(app) {
  return { ...app.window, id: app.windowId, pid: app.pid, sheet: app.sheetId ?? null };
}

function translation(app, ref) {
  if (!ref) return { dx: 0, dy: 0 };
  const live = windowOf(app);
  if (app.minimized || live.id == null || ["id", "pid", "sheet", "width", "height"].some((key) => live[key] !== ref[key])) {
    throw new SkyError("window_changed", "The window changed or closed. Look again before acting.");
  }
  return { dx: live.screenX - ref.screenX, dy: live.screenY - ref.screenY };
}

function buildSnapshot(app) {
  const nodes = app.nodes.map((node, index) => ({ ...node, index }));
  const selected = app.selection && app.nodes[app.focusedIndex]
    ? String(app.nodes[app.focusedIndex].value ?? "").slice(app.selection.start, app.selection.end)
    : "";
  return {
    app: app.id,
    appName: app.displayName,
    pid: app.pid,
    windowRef: windowOf(app),
    window: { ...app.window },
    windowTitle: app.nodes[0]?.name ?? app.displayName,
    focusedIndex: app.focusedIndex,
    selectedText: selected,
    minimized: app.minimized === true,
    parked: app.parked === true,
    hidden: app.hidden === true,
    frontmost: app.frontmost === true,
    main: app.main === true,
    nodes,
  };
}

export function createMemoryBackend() {
  const events = [];
  let clipboard = { text: "original-clipboard", html: "", markdown: "", format: "text" };
  let loading = false;
  const apps = new Map();

  function seed() {
    apps.set("com.opensky.Notes", {
      id: "com.opensky.Notes",
      displayName: "Notes",
      path: "/Applications/Notes.app",
      isRunning: false,
      pid: 400,
      windowId: 1,
      focused: false,
      focusedIndex: 1,
      window: { screenX: 100, screenY: 80, width: 320, height: 200 },
      nodes: [
        { role: "window", name: "Notes", value: null, bounds: { x: 0, y: 0, width: 320, height: 200 }, actions: ["raise"], states: ["showing"], depth: 0, parentIndex: null },
        { role: "text", name: "Body", value: "alpha beta alpha", bounds: { x: 20, y: 40, width: 280, height: 120 }, actions: [], states: ["showing", "editable"], depth: 1, parentIndex: 0, editable: true },
        { role: "button", name: "Save", value: null, bounds: { x: 20, y: 170, width: 80, height: 24 }, actions: ["press", "show menu"], states: ["showing"], depth: 1, parentIndex: 0 },
      ],
      selection: null,
      caret: 0,
      scroll: { x: 0, y: 0 },
    });
  }
  seed();
  // The screen for foreground mode: one display, the app in front, and a person who may be at the keyboard.
  // `windows`: what stands on it, the front one first, for an attached window (screen-window.mjs):
  // { id, app, title, x, y, width, height, layer?, part?, state?, fullScreen?, fixed?, least?, sign?, prompt?, asks?, buttons?, alert? }. `alerts`: the crash alerts a Mac shows.
  const screen = { displays: [{ x: 0, y: 0, width: 800, height: 600, main: true }], front: null, personActive: 0, windows: [] };
  const box = ({ x, y, width, height }) => ({ x, y, width, height });
  const open = (one) => (one.state ?? "open") === "open";
  const holds = (one, x, y) => open(one) && x >= one.x && y >= one.y && x < one.x + one.width && y < one.y + one.height;
  const whose = (one) => { const app = resolve(one.app); return { ...(app ? publicApp(app) : { id: one.app, displayName: one.app }), ...(one.alert ? { alert: one.alert } : {}), ...(one.prompt ? { question: question(one) } : {}) }; };
  // What a question of the system asks, as a Mac's driver reads it: `prompt` with `asks` and `buttons`.
  const question = (one) => ({ id: one.id, ...box(one), asks: one.asks ?? "", buttons: one.buttons ?? [], keys: true,
    pid: one.pid ?? 41, program: one.app, words: one.asks ?? "", may: Boolean(one.asks) && one.secret !== true });
  const questions = () => screen.windows.filter((one) => one.prompt && open(one)).map(question);
  const asking = (app) => { const one = screen.windows.find((item) => item.prompt && open(item) && item.app === app.id); return one ? { question: question(one) } : {}; };
  const partOf = (one, id, pid) => one.id === id || (one.part === true && whose(one).pid === pid);
  const windowAt = (x, y) => screen.windows.find((one) => !one.sign && holds(one, x, y));
  function leaveScreenToPerson() {
    if (screen.personActive <= 0) return;
    screen.personActive -= 1;
    throw new SkyError("person_active", "The person is using the mouse or keyboard");
  }

  function publicApp(app) {
    return { id: app.id, displayName: app.displayName, path: app.path, pid: app.pid, isRunning: app.isRunning, ...(app.alert ? { alert: app.alert } : {}) };
  }

  function record(type, detail) {
    events.push({ type, ...detail });
  }

  function resolve(query) {
    const needle = String(query);
    for (const app of apps.values()) {
      if (app.id === needle || app.displayName === needle || app.path === needle) return app;
      if (app.displayName.toLowerCase() === needle.toLowerCase()) return app;
    }
    return null;
  }

  function requireApp(query) {
    const app = resolve(query?.id ?? query);
    if (!app || !app.isRunning) throw new SkyError("app_not_found", `No running app matches ${query?.id ?? query}`);
    return app;
  }

  // The person working in this very app, as the drivers see it.
  function leaveToPerson(app) {
    if (screen.front == null || resolve(screen.front) !== app || screen.personActive <= 0) return;
    screen.personActive -= 1;
    throw new SkyError("person_active", "The person is using this app");
  }

  function insertText(app, text) {
    const node = app.nodes[app.focusedIndex];
    if (!node?.editable) return;
    let value = node.value ?? "";
    for (const char of text) {
      if (char === "\n" || char === "\r") {
        record("key", { app: app.id, key: "Return", targeted: true });
        value += "\n";
      } else {
        value += char;
      }
    }
    node.value = value;
  }

  return {
    platform: "linux",
    events,
    setLoading(value) {
      loading = value;
    },
    async appTerminated(app) {
      return resolve(app?.id)?.isRunning !== true;
    },
    async listApps() {
      return [...apps.values()].map((app) => ({
        id: app.id,
        displayName: app.displayName,
        path: app.path,
        isRunning: app.isRunning,
      }));
    },
    async identifyApp(query) {
      const app = resolve(query);
      return app ? publicApp(app) : null;
    },
    async appIcon(query) {
      return resolve(query) ? MEMORY_ICON : null;
    },
    screen,
    /** Still hands once nobody is at the keyboard. */
    async personIdle() { return screen.personActive > 0 ? 0 : 60; },
    async screenInfo() {
      const front = screen.front ? resolve(screen.front) : null;
      return {
        displays: screen.displays.map((display) => ({ ...display })),
        ...(screen.alerts?.length ? { alerts: [...screen.alerts] } : {}),
        ...(questions().length ? { questions: questions() } : {}),
        front: front ? { ...publicApp(front), ...asking(front), window: { x: front.window.screenX, y: front.window.screenY, width: front.window.width, height: front.window.height } } : null,
      };
    },
    async screenWindow({ app, id, front = false }) {
      const found = resolve(app.id);
      if (!found?.isRunning) return { app: null, windows: [], now: null };
      const own = screen.windows.filter((one) => resolve(one.app) === found && !one.part);
      let at = screen.windows.find((one) => one.id === id && resolve(one.app) === found);
      if (front && at) {
        leaveScreenToPerson();
        if (at.state === "minimized") at.state = "open";
        const above = screen.windows.filter((one) => one !== at && (one.layer ?? 0) > (at.layer ?? 0));
        screen.windows.splice(0, screen.windows.length, ...above, at, ...screen.windows.filter((one) => one !== at && !above.includes(one)));
        screen.front = found.id;
        record("window_front", { id });
      }
      if (at && !open(at)) at = null;
      const over = at ? screen.windows.slice(0, screen.windows.indexOf(at)).filter(open) : [];
      return {
        app: publicApp(found),
        windows: own.map((one, index) => ({ id: one.id, title: one.title, state: one.state ?? "open", main: index === 0 })),
        now: at ? {
          id: at.id, title: at.title, ...box(at), front: screen.front != null && resolve(screen.front) === found, fullScreen: at.fullScreen === true, movable: at.fixed !== true, resizable: at.fixed !== true,
          parts: over.filter((one) => partOf(one, at.id, found.pid)).map((one) => ({ id: one.id, ...box(one) })),
          above: over.filter((one) => !partOf(one, at.id, found.pid)).map((one) => ({ id: one.id, app: whose(one), ...box(one), stays: (one.layer ?? 0) > (at.layer ?? 0), sign: one.sign === true, prompt: one.prompt === true })),
          questions: questions(),
        } : null,
      };
    },
    async screenWindowPlace({ id, back = false, ...to }) {
      const at = screen.windows.find((one) => one.id === id);
      if (!at) throw new SkyError("window_changed", "The window closed.");
      if (!back) leaveScreenToPerson();
      Object.assign(at, { x: to.x, y: to.y, width: Math.max(to.width, at.least?.width ?? 0), height: Math.max(to.height, at.least?.height ?? 0) });
      record("window_place", { id, ...box(at), back });
      return box(at);
    },
    async systemQuestions() { return questions(); },
    async answerQuestion({ button, ...shown }) {
      const one = screen.windows.find((item) => item.prompt && open(item) && item.id === shown.id);
      if (!one) return "gone";
      const { pid, program, words, buttons, may } = question(one);
      if (!may || JSON.stringify([pid, program, words, buttons]) !== JSON.stringify([shown.pid, shown.program, shown.words, shown.buttons]) || !buttons.includes(button)) return "changed";
      if (screen.windows.slice(0, screen.windows.indexOf(one)).some((item) => open(item) && !item.sign && item.x < one.x + one.width && one.x < item.x + item.width && item.y < one.y + one.height && one.y < item.y + item.height)) return "covered";
      record("question_press", { id: one.id, button });
      if (one.stays) return "stands";
      one.state = "closed";
      return "pressed";
    },
    async screenAppAt({ x, y, inWindow }) {
      if (inWindow) {
        const one = windowAt(x, y);
        return one ? { ...whose(one), part: partOf(one, inWindow.id, inWindow.pid) } : null;
      }
      const front = screen.front ? resolve(screen.front) : null;
      const inside = (app) => app?.isRunning && x >= app.window.screenX && y >= app.window.screenY
        && x < app.window.screenX + app.window.width && y < app.window.screenY + app.window.height;
      const over = windowAt(x, y);
      if (over?.prompt) return whose(over);
      const found = inside(front) ? front : [...apps.values()].find(inside);
      return found ? publicApp(found) : null;
    },
    async screenPicture({ display, windows, window }) {
      if (windows) {
        const at = screen.windows.find((one) => one.id === windows[0]);
        if (!at || !open(at) || Object.keys(window).some((key) => (windows.length > 1 || key === "width" || key === "height") && at[key] !== window[key])) return { changed: true };
        record("window_picture", { windows, area: display.area });
      }
      const { width, height } = display.output ?? display;
      return { bytes: solidPng(width, height), width, height, area: display.area };
    },
    async screenInput(act) {
      if (act.display && !screen.displays.some((display) => sameDisplay(display, act.display))) {
        throw new SkyError("display_changed", "Display changed. Look at the screen again.");
      }
      leaveScreenToPerson();
      if (act.x === undefined && questions().length) throw new SkyError("off_limits", `A question of macOS is open: ${JSON.stringify(questions()[0].asks)}. Only the person answers it. Keys could go to it, so none was sent.`);
      if (act.inWindow) {
        const { id, pid, ...was } = act.inWindow;
        const at = screen.windows.find((one) => one.id === id && open(one));
        if (!at || at.width !== was.width || at.height !== was.height) throw new SkyError("window_changed", "The window changed or closed. Look again before acting.");
        const moved = { x: at.x - was.x, y: at.y - was.y };
        act = { ...act };
        if (act.x === undefined) {
          if (resolve(screen.front)?.pid !== pid) throw new SkyError("front_changed", "Another app is in front now. Nothing was done.");
        } else for (const [x, y] of [["x", "y"], ["toX", "toY"]]) {
          if (act[x] === undefined) continue;
          act[x] += moved.x;
          act[y] += moved.y;
          const there = windowAt(act[x], act[y]);
          if (!there || !partOf(there, id, pid)) throw new SkyError("front_changed", "Another window covers that place now. Nothing was done.");
        }
        delete act.inWindow;
      }
      if (act.windowRef) {
        const front = resolve(screen.front);
        const delta = front?.isRunning && translation(front, act.windowRef);
        if (!delta || delta.dx || delta.dy) throw new SkyError("window_changed", "The window changed or closed. Look again before acting.");
      }
      const target = act.app ? resolve(act.app.id) : null;
      if (act.kind === "typeText" && target?.nodes[target.focusedIndex]?.secure) throw new SkyError("secure_field", "A password field has the focus");
      const { app, ...rest } = act;
      record("screen", { ...rest, app: app?.id ?? null });
      if (act.kind === "typeText" && target) insertText(target, act.text);
    },
    async pill(state) {
      record("pill", { state });
      return { applied: true };
    },
    async pillCard(card) {
      record("pill_card", { card });
    },
    /** The person's press on the sign that is shown now, or that another one named. */
    onStopPressed(fn) {
      this.pressStop = (owner = events.findLast((one) => one.type === "pill")?.state.owner) => fn(owner);
    },
    onDriverLost(fn) {
      this.loseDriver = fn;
    },
    async ensureApp(query, options = {}) {
      const app = resolve(query);
      if (!app) throw new SkyError("app_not_found", `No app matches ${query}`);
      if (!app.isRunning && options.launch === false) throw new SkyError("app_not_running", `${app.displayName} is not running, so nothing was done. Reading it again opens it.`);
      if (!app.isRunning) {
        app.isRunning = true;
        record("launch", { app: app.id, background: options.background !== false, activate: false });
      }
      return {
        id: app.id,
        displayName: app.displayName,
        path: app.path,
        pid: app.pid,
        isRunning: true,
      };
    },
    async tree(appRef) {
      const app = requireApp(appRef);
      return buildSnapshot(app);
    },
    async screenshot({ app, snapshot }) {
      const windowRef = app ? windowOf(requireApp(app)) : snapshot.windowRef;
      const { width, height } = windowRef ?? snapshot.window;
      return { bytes: solidPng(width, height), width, height, windowRef, fileWritten: false };
    },
    async unminimize(app) {
      const found = requireApp(app);
      found.minimized = false;
      found.hidden = false;
    },
    async restoreMinimized(app) {
      const found = requireApp(app);
      const wasMain = found.main === true;
      const wasFront = found.frontmost === true;
      const minimized = Boolean(found.minimized);
      const parked = Boolean(found.parked);
      const restored = minimized || parked;
      const omitFocus = restored ? !wasMain : false;
      found.minimized = false;
      found.parked = false;
      found.hidden = false;
      record("restore_minimized", { app: found.id });
      return { omitFocus, main: wasMain, front: wasFront, restored, minimized, parked };
    },
    async settleRestored() {},
    asActive: true,
    async click({ app, windowRef, x, y, button, count, key, duration, elementIndex, asActive }) {
      const found = requireApp(app);
      leaveToPerson(found);
      const { dx, dy } = translation(found, windowRef);
      x += dx;
      y += dy;
      found.focused = true;
      record("click", { app: found.id, x, y, button, count, key, duration, elementIndex, targeted: true, ...(asActive ? { asActive } : {}) });
      const localX = x - found.window.screenX;
      const localY = y - found.window.screenY;
      const hit = found.nodes.find((node, index) => {
        const b = node.bounds;
        return index > 0 && localX >= b.x && localY >= b.y && localX < b.x + b.width && localY < b.y + b.height;
      });
      if (hit) found.focusedIndex = found.nodes.indexOf(hit);
    },
    async drag({ app, windowRef, fromX, fromY, toX, toY, asActive }) {
      const found = requireApp(app);
      leaveToPerson(found);
      const { dx, dy } = translation(found, windowRef);
      record("drag", { app: found.id, fromX: fromX + dx, fromY: fromY + dy, toX: toX + dx, toY: toY + dy, targeted: true, ...(asActive ? { asActive } : {}) });
    },
    async scroll({ app, windowRef, x, y, direction, clicks, pages, elementIndex }) {
      const found = requireApp(app);
      leaveToPerson(found);
      const { dx, dy } = translation(found, windowRef);
      x += dx;
      y += dy;
      const delta = direction === "up" || direction === "left" ? -clicks : clicks;
      if (direction === "left" || direction === "right") found.scroll.x += delta;
      else found.scroll.y += delta;
      record("scroll", { app: found.id, x, y, direction, clicks, pages, elementIndex, scroll: { ...found.scroll } });
    },
    async typeText({ app, text }) {
      const found = requireApp(app);
      leaveToPerson(found);
      record("type", { app: found.id, text, targeted: true });
      insertText(found, text);
    },
    async pressKey({ app, key, duration }) {
      const found = requireApp(app);
      leaveToPerson(found);
      record("key", { app: found.id, key, duration, targeted: true });
      if (key === "ctrl+v" || key === "super+v") {
        const pasted = clipboard.format === "html" ? clipboard.html || clipboard.text : clipboard.text;
        insertText(found, pasted);
      } else if (key === "BackSpace" || key === "Delete") {
        const node = found.nodes[found.focusedIndex];
        if (node?.editable && found.selection) {
          const { start, end } = found.selection;
          node.value = node.value.slice(0, start) + node.value.slice(end);
          found.selection = null;
          found.caret = start;
        }
      }
    },
    async setValue({ app, elementIndex, value }) {
      const found = requireApp(app);
      const node = found.nodes[elementIndex];
      if (!node?.editable) throw new SkyError("not_editable", `Element ${elementIndex} is not editable`);
      node.value = value;
      record("set_value", { app: found.id, elementIndex, value });
    },
    async selectText({ app, elementIndex, text, prefix, suffix, selectionType }) {
      const found = requireApp(app);
      const node = found.nodes[elementIndex];
      const hay = node?.value ?? "";
      const matches = [];
      let from = 0;
      while (from <= hay.length) {
        const at = hay.indexOf(text, from);
        if (at < 0) break;
        const before = hay.slice(0, at);
        const after = hay.slice(at + text.length);
        const prefixOk = prefix == null || before.endsWith(prefix);
        const suffixOk = suffix == null || after.startsWith(suffix);
        if (prefixOk && suffixOk) matches.push(at);
        from = at + 1;
      }
      if (matches.length === 0) throw new SkyError("text_not_found", `No match for ${JSON.stringify(text)}`);
      if (matches.length > 1) throw new SkyError("ambiguous_match", `More than one match for ${JSON.stringify(text)}`);
      const start = matches[0];
      const end = start + text.length;
      if (selectionType === "cursor_before") {
        found.selection = null;
        found.caret = start;
      } else if (selectionType === "cursor_after") {
        found.selection = null;
        found.caret = end;
      } else {
        found.selection = { start, end };
        found.caret = end;
      }
      const result = { start, end, caret: found.caret };
      record("select_text", { app: found.id, elementIndex, ...result, selectionType });
      return result;
    },
    async secondary({ app, elementIndex, action }) {
      const found = requireApp(app);
      const node = found.nodes[elementIndex];
      const names = (node.actions ?? []).map((name) => canonicalAction(name));
      const wanted = canonicalAction(action);
      if (!names.includes(wanted)) {
        throw new SkyError("unknown_action", `Missing action ${action}`);
      }
      record("secondary", { app: found.id, elementIndex, action: wanted });
    },
    async clipboardGet() {
      return clone(clipboard);
    },
    async clipboardSet(next) {
      // (`over`: what is put back only takes the place of the script's own text.)
      if (next.over != null && clipboard.text !== next.over) return { put: "newer" };
      clipboard = {
        text: next.text ?? "",
        html: next.html ?? (next.format === "html" ? next.text : ""),
        markdown: next.markdown ?? (next.format === "md" ? next.text : ""),
        format: next.format ?? "text",
      };
      record("clipboard", { format: clipboard.format, text: clipboard.text, html: clipboard.html });
    },
    async isLoading() {
      return loading;
    },
    async releaseKeys() {
      record("release_keys", {});
    },
    snapshot(query) {
      const app = resolve(query);
      return app ? buildSnapshot(app) : null;
    },
    configure(query, patch) {
      const app = resolve(query);
      if (!app) throw new SkyError("app_not_found", `No app matches ${query}`);
      Object.assign(app, patch);
    },
  };
}
