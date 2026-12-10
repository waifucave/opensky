// The picture's cost in Node, step by step, as cua.mjs and server.mjs handle it: read the
// JPEG file, copy it into a Uint8Array, base64 it into the MCP result, and serialize the
// whole tools/call response.
//   node bench/payload.mjs --jpeg <1920x1080.jpeg> [--n 50]
import { readFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { createRun, flag, sample } from "./lib.mjs";

const argv = process.argv.slice(2);
const file = flag(argv, "jpeg", null);
if (!file) {
  console.error("--jpeg <file> is required (bench/make-image.mjs + sips)");
  process.exit(2);
}
const N = Number(flag(argv, "n", 50));
const bytes = statSync(file).size;
const run = createRun("payload", { file, bytes, N });
run.note("jpeg bytes", bytes);

run.row("read the JPEG file (readFile)", await sample(N, () => readFile(file), { warmup: 3 }), { bytes });
const buffer = await readFile(file);
run.row("copy into a Uint8Array (cua readShot)", await sample(N, () => new Uint8Array(buffer), { warmup: 3 }), { bytes });
const view = new Uint8Array(buffer);
run.row("Buffer.from(bytes).toString(base64) (server.mjs)", await sample(N, () => Buffer.from(view).toString("base64"), { warmup: 3 }), { bytes });
const data = Buffer.from(view).toString("base64");
const response = {
  jsonrpc: "2.0",
  id: 9,
  result: { content: [{ type: "image", data, mimeType: "image/jpeg" }, { type: "text", text: "ok" }], isError: false },
};
run.row("JSON.stringify of the MCP response with the picture", await sample(N, () => JSON.stringify(response), { warmup: 3 }), { chars: data.length });
const line = JSON.stringify(response);
run.row("Buffer.from(line) + newline (encodeMessage)", await sample(N, () => Buffer.concat([Buffer.from(line), Buffer.from("\n")]), { warmup: 3 }));
run.row("client side: JSON.parse of that response", await sample(N, () => JSON.parse(line), { warmup: 3 }));
run.save();
