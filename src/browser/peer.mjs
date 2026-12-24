import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";

const PEER_PY = `
import ctypes, json, sys
fd = 0
libc = ctypes.CDLL(None, use_errno=True)

def linux():
    class Ucred(ctypes.Structure):
        _fields_ = [("pid", ctypes.c_int32), ("uid", ctypes.c_uint32), ("gid", ctypes.c_uint32)]
    cred = Ucred()
    length = ctypes.c_uint32(ctypes.sizeof(cred))
    libc.getsockopt.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
    libc.getsockopt.restype = ctypes.c_int
    if libc.getsockopt(fd, 1, 17, ctypes.byref(cred), ctypes.byref(length)) != 0:
        return None
    if cred.pid <= 0:
        return None
    return {"pid": int(cred.pid), "uid": int(cred.uid)}

def macos():
    pid = ctypes.c_int()
    length = ctypes.c_uint32(ctypes.sizeof(pid))
    libc.getsockopt.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
    libc.getsockopt.restype = ctypes.c_int
    if libc.getsockopt(fd, 0, 0x002, ctypes.byref(pid), ctypes.byref(length)) != 0 or pid.value <= 0:
        return None
    uid = ctypes.c_uint32()
    gid = ctypes.c_uint32()
    libc.getpeereid.argtypes = [ctypes.c_int, ctypes.POINTER(ctypes.c_uint32), ctypes.POINTER(ctypes.c_uint32)]
    libc.getpeereid.restype = ctypes.c_int
    if libc.getpeereid(fd, ctypes.byref(uid), ctypes.byref(gid)) != 0:
        return {"pid": int(pid.value), "uid": -1}
    return {"pid": int(pid.value), "uid": int(uid.value)}

info = linux() or macos()
if not info:
    sys.exit(1)
json.dump(info, sys.stdout)
`;

/** Linux SO_PEERCRED or macOS LOCAL_PEERPID. `{ available: false }` when the OS cannot say. */
export function readPeer(socket) {
  const fd = socket?._handle?.fd;
  if (typeof fd !== "number" || fd < 0) return { available: false };
  // On a Mac without Apple's developer tools `python3` is a stand-in that puts their installer on the screen.
  if (process.platform === "darwin" && !process.env.OPENSKY_PYTHON && spawnSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore", timeout: 2000 }).status !== 0) return { available: false };
  // The socket is the child's standard input: under Bun a child started here with a fourth descriptor could later close others of this process.
  const result = spawnSync(process.env.OPENSKY_PYTHON ?? "python3", ["-c", PEER_PY], {
    stdio: [fd, "pipe", "pipe"],
    encoding: "utf8",
    timeout: 2000,
  });
  if (result.error || result.status !== 0 || !result.stdout) return { available: false };
  try {
    const parsed = JSON.parse(result.stdout);
    if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return { available: false };
    return { available: true, pid: parsed.pid, uid: Number(parsed.uid) };
  } catch {
    return { available: false };
  }
}

/** A /proc cmdline (NUL separated) that belongs to Node, or to Bun when the runtime was started with bun. */
export function cmdlineLooksLikeNode(text) {
  if (!text) return true;
  if (text.includes("node")) return true;
  const first = text.split("\0")[0] ?? "";
  return first.split("/").pop() === "bun";
}

/** A command line that cannot be read (no /proc, as on macOS, or any other read error) passes. */
export async function processLooksLikeNode(pid, read = readFile) {
  try {
    return cmdlineLooksLikeNode((await read(`/proc/${pid}/cmdline`)).toString("utf8"));
  } catch {
    return true;
  }
}
