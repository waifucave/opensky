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
