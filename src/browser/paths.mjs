import os from "node:os";
import path from "node:path";

export function stateHome({ home = os.homedir(), dev = false, env = process.env } = {}) {
  if (env.OPENSKY_BROWSER_HOME) return env.OPENSKY_BROWSER_HOME;
  return path.join(home, dev ? ".opensky-dev" : ".opensky");
}

export function defaultSocketPath({
  home,
  dev = false,
  env = process.env,
  platform = process.platform,
} = {}) {
  if (env.OPENSKY_BROWSER_SOCKET) return env.OPENSKY_BROWSER_SOCKET;
  if (platform === "win32") {
    return dev ? "\\\\.\\pipe\\opensky-browser-dev" : "\\\\.\\pipe\\opensky-browser";
  }
  return path.join(stateHome({ home, dev, env }), "run", "browser.sock");
}

export function isPipePath(socketPath) {
  return socketPath.startsWith("\\\\.\\pipe\\") || socketPath.startsWith("//./pipe/");
}

/** Where the two ends meet: the socket itself, or on Windows a pipe named after its path, which is no pipe name. */
export function meetingPath(socketPath, platform = process.platform) {
  if (platform !== "win32" || isPipePath(socketPath)) return socketPath;
  let hash = 0x811c9dc5;
  for (const ch of String(socketPath).replaceAll("\\", "/")) {
    hash ^= ch.codePointAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `\\\\.\\pipe\\moss-opensky-browser-${hash.toString(16).padStart(8, "0")}`;
}

/** Pid and token live beside the socket, or in the state directory for a Windows pipe. */
export function credentialPaths(socketPath, options = {}) {
  const dir = isPipePath(socketPath)
    ? path.join(stateHome(options), "run")
    : path.dirname(socketPath);
  return {
    dir,
    pidPath: path.join(dir, "browser.pid"),
    tokenPath: path.join(dir, "browser.token"),
  };
}
