import { EXTENSION_BROWSER_ID } from "./access.mjs";
import { questionRefusal } from "./system-question.mjs";

// Three rules about particular apps, the same on every host.
//
// Off limits: MOSS's own windows, where the person answers cards, and the system's own permission and password
// windows. They are refused without a question, attached or in the foreground.
//
// Browsers are the person's own browser however it is reached: as an app, or through its extension.
//
// Terminals are asked for like any app; the question carries one line saying what makes them different.

const MOSS_IDS = /^com\.waifucave\.moss(\.|$)/;
// The programs that draw them on Windows and Linux: both apps, the helper that draws cards and the island, the screen helper, and each one's dev build.
const MOSS_PROGRAM = /^moss([ -](app|code|host|screen|dev))*$/;

const SYSTEM_PROMPTS = new Set([
  // macOS
  "com.apple.securityagent", "com.apple.usernotificationcenter", "com.apple.localauthentication.uiagent",
  "com.apple.accessibility.universalaccessauthwarn", "com.apple.loginwindow", "com.apple.coreservices.uiagent",
  // Windows, by program
  "consent", "credentialuibroker", "logonui", "lockapp",
  // Linux
  "polkit-gnome-authentication-agent-1", "polkit-kde-authentication-agent-1", "lxqt-policykit-agent", "lxpolkit", "gcr-prompter", "org.gnome.keyring.systemprompter",
]);

const TERMINALS = new Set([
  "com.apple.terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "dev.warp.warp-stable", "net.kovidgoyal.kitty", "org.alacritty", "com.github.wez.wezterm", "co.zeit.hyper", "org.tabby",
  "microsoft.windowsterminal_8wekyb3d8bbwe!app", "windowsterminal", "cmd", "powershell", "pwsh", "conhost", "openconsole", "wsl", "mintty", "wezterm-gui",
  "org.gnome.terminal", "gnome-terminal", "gnome-terminal-server", "org.gnome.ptyxis", "org.gnome.console", "org.kde.konsole", "konsole", "xterm", "uxterm", "xfce4-terminal", "tilix", "com.gexperts.tilix", "terminator", "foot", "alacritty", "kitty", "ghostty",
]);

export const TERMINAL_NOTE = "This app can run commands.";

// An app's identifier, and the program's own name when the identifier is a path or a file name. Never the name shown,
// which any app can choose.
function names(app) {
  const id = String(app?.id ?? "").toLowerCase();
  const program = id.split(/[\\/]/).pop().replace(/\.exe$/, "");
  return [id, program];
}

/** The program on a Mac that shows permission questions shows crash alerts too. The driver says which it is, in `alert`, only where the window is
 *  positively one (SkyDriver.swift, crashAlert), and looks again before each act; without that word all of it is the person's. */
const ALERT_PROGRAM = "com.apple.usernotificationcenter";

export function isOffLimits(app) {
  if (typeof app?.alert === "string" && app.alert && String(app.id).toLowerCase() === ALERT_PROGRAM) return false;
  return names(app).some((name) => MOSS_IDS.test(name) || MOSS_PROGRAM.test(name) || SYSTEM_PROMPTS.has(name));
}

export function noteFor(app) {
  if (app?.alert && !isOffLimits(app)) return `It shows ${app.alert}.`;
  return names(app).some((name) => TERMINALS.has(name)) ? TERMINAL_NOTE : null;
}

/** `at`: where a question of the system lies in the agent's picture, when that is known. */
export function refuseOffLimits(app, at) {
  if (!isOffLimits(app)) return;
  const error = new Error(app.question ? questionRefusal(app.question, at) : `"${app.displayName || app.id}" is off limits: only the person works there. Nothing was done.`);
  error.code = "off_limits";
  throw error;
}

// Apps known to take a press from the real mouse only: one sent to them in the background changes nothing. They draw all they show, and so do others that take
// such a press well, so neither their element list nor their window tells it, only their name. By bundle id.
const REAL_MOUSE = new Set(["com.now.gg.bluestacks"]);

export function needsRealMouse(app) {
  return REAL_MOUSE.has(String(app?.id ?? "").toLowerCase());
}

// The browsers that can carry the extension, and the others. By identifier: a bundle id on a Mac, the program's file name on
// Windows, the desktop entry's name on Linux.
const CHROMIUM = [
  "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary", "org.chromium.Chromium", "com.microsoft.edgemac",
  "com.brave.Browser", "com.vivaldi.Vivaldi", "com.operasoftware.Opera", "com.operasoftware.OperaGX", "company.thebrowser.Browser",
  "chrome.exe", "msedge.exe", "brave.exe", "vivaldi.exe", "opera.exe", "chromium.exe",
  "google-chrome", "google-chrome-beta", "google-chrome-unstable", "chromium", "chromium-browser", "chromium_chromium", "microsoft-edge", "brave-browser", "brave_brave", "vivaldi-stable", "opera", "opera_opera",
];
const OTHERS = ["com.apple.Safari", "org.mozilla.firefox", "firefox.exe", "firefox", "firefox_firefox", "firefox-esr", "org.gnome.Epiphany", "app.zen-browser.zen", "zen.exe"];
const BROWSERS = new Set([...CHROMIUM, ...OTHERS].map((id) => id.toLowerCase()));
/** What a caller may type for one, when the app itself could not be looked up. */
const BROWSER_NAMES = /^((google )?chrome|chromium|(microsoft )?edge|brave( browser)?|vivaldi|opera( gx)?|arc|safari|firefox)$/i;

export function isBrowser(app) {
  return names(app).some((name) => BROWSERS.has(name) || BROWSERS.has(`${name}.exe`)) || (app?.id === undefined && (BROWSER_NAMES.test(String(app?.displayName ?? "")) || BROWSERS.has(String(app?.displayName ?? "").toLowerCase())));
}

/** The other ways to the browser this app is; none for an app that is no browser. */
export function otherWays(app) {
  return isBrowser(app) ? [EXTENSION_BROWSER_ID] : [];
}

/** The apps a browser reached through its extension may be. */
export const EXTENSION_BROWSER_APPS = CHROMIUM;
