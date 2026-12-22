// Two rules about particular apps, the same on every host.
//
// Off limits: MOSS's own windows, where the person answers cards, and the system's own permission and password
// windows. They are refused without a question, attached or in the foreground.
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

export function isOffLimits(app) {
  return names(app).some((name) => MOSS_IDS.test(name) || MOSS_PROGRAM.test(name) || SYSTEM_PROMPTS.has(name));
}

export function noteFor(app) {
  return names(app).some((name) => TERMINALS.has(name)) ? TERMINAL_NOTE : null;
}

export function refuseOffLimits(app) {
  if (!isOffLimits(app)) return;
  const error = new Error(`"${app.displayName || app.id}" is off limits to OpenSky: only the person works there. Nothing was done.`);
  error.code = "off_limits";
  throw error;
}
