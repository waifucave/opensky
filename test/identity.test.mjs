// The repo names no other company's product in what a model reads or in how OpenSky
// identifies itself: serverInfo, server instructions, tool descriptions, the guide and the
// README's first section, in both host modes. The word "Codex" may appear where it names the
// Codex plugin host. The Codex interop fields on an approval prompt (src/repl/elicit.mjs) are
// not model-facing text and are not checked here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { anthropicTools, computerTool, jsTool } from "../src/openai/schema.mjs";
import { confirmationParagraph, guideFor } from "../src/repl/moss.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { Sky } from "../src/sky.mjs";

const NAMES = ["ChatGPT", "OpenAI", "oai", "iab", "mcpapps", "rmcp"];

/** Every listed name found as a whole word, case ignored. */
export function namedProducts(text) {
  return NAMES.filter((name) => new RegExp(`(?<![A-Za-z0-9])${name}(?![A-Za-z0-9])`, "i").test(text));
}

function descriptions(value, out = []) {
  if (Array.isArray(value)) for (const item of value) descriptions(item, out);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "description" && typeof item === "string") out.push(item);
      else descriptions(item, out);
    }
  }
  return out;
}

async function serve(host) {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const parser = createFrameParser((message) => messages.push(message));
  output.on("data", (chunk) => parser(chunk));
  const sky = new Sky(createMemoryBackend(), { sleep: async () => {}, now: () => 0 });
  const attached = await attachMcp({ input, output, sky, host });
  const ask = async (id, method, params) => {
    input.write(encodeMessage({ jsonrpc: "2.0", id, method, params }));
    const deadline = Date.now() + 8000;
    while (!messages.some((message) => message.id === id) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return messages.find((message) => message.id === id);
  };
  try {
    const init = await ask(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    const list = await ask(2, "tools/list");
    const first = await ask(3, "tools/call", { name: "js", arguments: { code: "nodeRepl.write(agent.documentation.get() + agent.documentation.get('confirmation'))" } });
    return {
      serverInfo: JSON.stringify(init.result.serverInfo),
      instructions: init.result.instructions,
      tools: descriptions(list.result.tools).join("\n"),
      guide: (first.result.content ?? []).map((item) => item.text ?? "").join("\n"),
    };
  } finally {
    attached.close();
  }
}

function readmeFirstSection() {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const end = readme.indexOf("\n## ");
  return end < 0 ? readme : readme.slice(0, end);
}

test("the repo names no other company's product in its model-facing text or identity", async () => {
  const places = { readme: readmeFirstSection() };
  for (const host of ["codex", "moss"]) {
    const served = await serve(host);
    assert.equal(JSON.parse(served.serverInfo).name, "opensky", host);
    for (const [key, text] of Object.entries(served)) places[`${host} ${key}`] = text;
    places[`${host} guide from moss.mjs`] = `${guideFor(host)}\n${confirmationParagraph()}`;
  }
  places["adapter tools"] = descriptions([computerTool(), jsTool(), anthropicTools()]).join("\n");
  for (const [place, text] of Object.entries(places)) {
    assert.ok(typeof text === "string" && text.length > 0, `${place} is empty`);
    assert.deepEqual(namedProducts(text), [], `${place} names ${namedProducts(text).join(", ")}`);
  }
});

test("the product-name check finds a planted name and leaves ordinary words alone", () => {
  assert.deepEqual(namedProducts("Run this in ChatGPT."), ["ChatGPT"]);
  assert.deepEqual(namedProducts("import from @oai/sky"), ["oai"]);
  assert.deepEqual(namedProducts("the iab browser"), ["iab"]);
  assert.deepEqual(namedProducts("server rmcp 1.5.0, openai/x"), ["OpenAI", "rmcp"]);
  assert.deepEqual(namedProducts("a variable, a reliable koala, the Codex plugin"), []);
});
