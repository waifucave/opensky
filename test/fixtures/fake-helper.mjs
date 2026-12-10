// A stand-in for OpenSky Helper.app: listens on --socket, answers one JSON line per request.
// Serves one client at a time like the real helper. A request with cmd "drop" closes the connection.
import { mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const at = args.indexOf("--socket");
const socketPath = args[at + 1];
mkdirSync(path.dirname(socketPath), { recursive: true });
rmSync(socketPath, { force: true });
const server = net.createServer((socket) => {
  socket.on("error", () => {});
  readline.createInterface({ input: socket }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.cmd === "drop") {
      socket.destroy();
      return;
    }
    socket.write(`${JSON.stringify({ id: message.id, ok: true, result: { cmd: message.cmd, pid: process.pid } })}\n`);
  });
});
server.listen(socketPath);
process.on("SIGTERM", () => {
  rmSync(socketPath, { force: true });
  process.exit(0);
});
