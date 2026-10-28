import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { macosDriverPath } from "../src/backends/macos.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_CODEX = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";

const TASKS = [
  ["list_apps", "Call sky.list_apps() and do not touch other apps."],
  ["get_app_state", "Call sky.get_app_state({ app: \"TextEdit\" }) and read the text."],
  ["type_text", "Call sky.type_text to insert the marker into TextEdit."],
  ["press_key", "Call sky.press_key with key \"Return\" in TextEdit."],
  ["click", "Call sky.click on the TextEdit document, using element_index when the tree has one."],
  ["scroll", "Call sky.scroll in TextEdit, direction down, pages 0.25."],
  ["drag", "Call sky.drag a short distance inside the TextEdit window."],
  ["paste", "Call sky.paste with format text, then confirm the previous clipboard is restored."],
  ["set_value", "Call sky.set_value on the editable text element if the tree exposes one."],
  ["select_text", "Call sky.select_text on the marker, with a prefix or suffix if the match would be ambiguous."],
  ["perform_secondary_action", "Call sky.perform_secondary_action only if that action name is listed on the element. If none is listed, say so and do not invent a name."],
];

export function referenceEnv(base = process.env) {
  const env = { ...base };
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  delete env.OPENAI_API_TOKEN;
  return env;
}

export function codexExecArgs({ workdir, lastMessage, prompt }) {
  return [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--ephemeral",
    "--enable",
    "computer_use",
    "--sandbox",
    "danger-full-access",
    "-c",
    'approval_policy="never"',
    "-c",
    'computer_use.macos.bundle_ids={"com.apple.TextEdit"="allow"}',
    "--cd",
    workdir,
    "--output-last-message",
    lastMessage,
    prompt,
  ];
}

export function taskPrompt(id, instruction, marker) {
  return [
    "Use the Computer Use plugin through its normal JavaScript REPL.",
    "Import sky from \"@oai/sky\" if sky is not already global.",
    "Target only TextEdit, bundle id com.apple.TextEdit.",
    "Do not close documents you did not create. Do not type into any other app.",
    instruction,
    `The marker for this task is ${JSON.stringify(marker)}.`,
    `When you are finished, reply with one JSON object and no other text: {"id":${JSON.stringify(id)},"ok":true}.`,
  ].join(" ");
}

const MARKER_TASKS = new Set(["type_text", "paste", "set_value", "select_text"]);

export function resolveOutDir(out, cwd = process.cwd()) {
  if (out == null || out === true) return path.resolve(cwd);
  return path.resolve(cwd, String(out));
}

export function valuesOf(snapshot) {
  return (snapshot?.nodes ?? []).map((node) => String(node.value ?? "")).join("\n");
}

function isVerticalBar(node) {
  const orientation = String(node.orientation ?? "");
  if (/horizontal/i.test(orientation)) return false;
  if (/vertical/i.test(orientation)) return true;
  const bounds = node.bounds;
  if (bounds && Number(bounds.height) > 0 && Number(bounds.width) > 0) {
    return Number(bounds.height) >= Number(bounds.width);
  }
  return false;
}

export function scrollBarValue(snapshot) {
  const bars = (snapshot?.nodes ?? []).filter((node) => {
    const role = String(node.role ?? "");
    if (!/scroll bar|AXScrollBar/i.test(role)) return false;
    if (node.value == null || node.value === "") return false;
    return Number.isFinite(Number(node.value));
  });
  const enabled = (node) => !(node.states ?? []).includes("disabled");
  const bar = bars.find((node) => isVerticalBar(node) && enabled(node))
    ?? bars.find((node) => isVerticalBar(node));
  if (!bar) return null;
  return Number(bar.value);
}

export function valueTarget(nodes) {
  return (nodes ?? []).find((node) => {
    const role = String(node.role ?? "");
    const states = node.states ?? [];
    const textRole = /AXTextArea|AXTextField|AXSearchField|text entry area|text field/i.test(role);
    return textRole && (states.includes("settable") || states.includes("editable"));
  }) ?? null;
}

export function scrollMoved(before, after) {
  if (before == null || after == null) return "missing";
  if (before !== after) return "moved";
  if (before === 0 || before === 1) return "limit";
  return "unchanged";
}

async function readTree(sky, appId) {
  if (!sky.backend?.tree) return null;
  try {
    return await sky.backend.tree({ id: appId });
  } catch {
    return null;
  }
}

export function lastClaimsOk(text, id) {
  const source = String(text ?? "").trim();
  if (!source) return false;
  const candidates = [source];
  const match = source.match(/\{[^{}]*"ok"\s*:\s*true[^{}]*\}/);
  if (match) candidates.push(match[0]);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed?.ok !== true) continue;
      if (parsed.id != null && parsed.id !== id) continue;
      return true;
    } catch {
      // Keep looking. Codex sometimes wraps the JSON in a sentence.
    }
  }
  return false;
}

export function judgeReferenceCase({ id, exitCode, stdout = "", lastMessage = "", observed = false }) {
  const claimed = lastClaimsOk(lastMessage, id);
  const called = String(stdout).includes(id) && /"ok"\s*:\s*true/.test(stdout);
  let status = "inconclusive";
  if (exitCode == null) status = "timeout";
  else if (MARKER_TASKS.has(id)) {
    if (observed && (claimed || exitCode === 0)) status = "pass";
    else if (exitCode !== 0) status = "fail";
  } else if (claimed || (exitCode === 0 && called)) status = "pass";
  else if (exitCode !== 0) status = "fail";
  return { status, claimed, called };
}

export async function runMacParity(argv = []) {
  const flags = parseFlags(argv);
  const outDir = resolveOutDir(flags.out);
  await mkdir(outDir, { recursive: true });
  const report = {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    codexPath: flags.codex ?? process.env.OPENSKY_CODEX ?? DEFAULT_CODEX,
    reference: [],
    ours: [],
    permissions: null,
    notes: [
      "The reference side runs the bundled Codex CLI with codex exec. It does not attach to private ChatGPT IPC and it does not read auth files.",
      "OPENAI_API_KEY, CODEX_API_KEY, and OPENAI_API_TOKEN are removed from the child environment. The CLI keeps using the signed-in session already on this Mac.",
      "Reference failures are recorded. They do not by themselves fail the process. Our backend failures do.",
    ],
  };
  let code = 0;
  try {
    if (process.platform !== "darwin") {
      report.notes.push("This command is for the Mac. It wrote this report and did not launch Codex.");
      code = 2;
    } else {
      await ensureInstall();
      try {
        report.permissions = await prepareHelper();
      } catch (error) {
        report.ours = [{ id: "prepare", status: "fail", detail: errorMessage(error) }];
        code = 1;
      }
      if (code === 0) {
        try {
          report.ours = await runOurs();
        } catch (error) {
          report.ours = [{ id: "run", status: "fail", detail: errorMessage(error) }];
        }
        if (!flags["skip-reference"]) {
          try {
            report.reference = await runReference(report.codexPath, outDir);
          } catch (error) {
            report.reference = [{ id: "reference", status: "fail", detail: errorMessage(error) }];
          }
        }
        if (report.ours.some((item) => item.status === "fail")) code = 1;
      }
    }
  } catch (error) {
    report.notes.push(errorMessage(error));
    if (!report.ours.length) report.ours = [{ id: "run", status: "fail", detail: errorMessage(error) }];
    code = 1;
  }
  return finish(report, outDir, code);
}

async function ensureInstall() {
  const { existsSync } = await import("node:fs");
  if (existsSync(path.join(root, "node_modules"))) return;
  await runCommand("npm", ["install"], root);
}

async function prepareHelper() {
  const source = path.join(root, "drivers/macos/SkyDriver.swift");
  const binary = macosDriverPath();
  await runCommand("swiftc", ["-O", "-o", binary, source, "-framework", "Cocoa", "-framework", "ApplicationServices", "-framework", "Carbon", "-framework", "CoreVideo", "-framework", "ScreenCaptureKit"], root);
  const { createMacosBackend } = await import("../src/backends/macos.mjs");
  const backend = createMacosBackend({ binary });
  try {
    const ping = await backend.permissions(true);
    return {
      helper: binary,
      accessibility: Boolean(ping.accessibility),
      screenRecording: Boolean(ping.screenRecording),
      steps: permissionSteps(binary),
    };
  } finally {
    await backend.close?.();
  }
}

function permissionSteps(binary) {
  return [
    "Open System Settings, then Privacy & Security, then Accessibility.",
    "Enable the terminal you used to launch this script.",
    `Enable the helper binary ${binary}. If it is missing, run this script once so macOS can prompt, then toggle the helper on.`,
    "Open System Settings, then Privacy & Security, then Screen Recording.",
    "Enable the same terminal and the same helper.",
    "Quit the terminal completely and open it again.",
    "Run node scripts/macos-parity.mjs again.",
  ];
}

async function runOurs() {
  const { createSky } = await import("../src/sky.mjs");
  const sky = await createSky({ backendName: "macos" });
  return collectBackendSteps(sky);
}

export async function collectBackendSteps(sky) {
  const results = [];
  const stamp = Date.now();
  const typed = `opensky-type-${stamp}`;
  const pasted = `opensky-paste-${stamp}`;
  const written = `opensky-set-${stamp}`;
  try {
    let appId = "TextEdit";
    await record(results, "list_apps", async () => {
      const apps = await sky.list_apps();
      if (!Array.isArray(apps)) throw new Error("list_apps did not return an array");
      const hidden = apps.filter((app) => app?.id === "com.apple.loginwindow" || app?.id === "com.apple.WindowManager");
      if (hidden.length) throw new Error(`list_apps included background processes: ${hidden.map((app) => app.id).join(", ")}`);
    });
    await record(results, "get_app_state", async () => {
      const state = await sky.get_app_state({ app: "TextEdit" });
      appId = state.app;
      if (!state.screenshot?.url?.startsWith("file:")) {
        if (!state.screenshot?.error) throw new Error(`screenshot url ${state.screenshot?.url}`);
      }
      if (!state.text.includes("Window:")) throw new Error("tree is missing the window header");
      if (!state.text.includes("The focused UI element")) throw new Error("tree is missing the focused element");
      if (!state.text.includes("Selected text:")) throw new Error("tree is missing selected text");
    });
    await record(results, "type_text", async () => {
      await sky.type_text({ app: appId, text: typed });
      const state = await sky.get_app_state({ app: appId, disableDiff: true });
      if (!state.text.includes(typed)) throw new Error("marker was not visible in the tree");
      const snapshot = await readTree(sky, appId);
      if (snapshot && !valuesOf(snapshot).includes(typed)) {
        throw new Error("marker was not in an accessibility value");
      }
    });
    await record(results, "press_key", async () => {
      const beforeTree = await readTree(sky, appId);
      await sky.press_key({ app: appId, key: "x" });
      const afterTree = await readTree(sky, appId);
      if (beforeTree && afterTree && valuesOf(afterTree) === valuesOf(beforeTree)) {
        throw new Error("press_key did not change an accessibility value");
      }
    });
    await record(results, "click", async () => {
      const beforeTree = await readTree(sky, appId);
      const before = beforeTree ? `${beforeTree.focusedIndex ?? ""}:${beforeTree.selectedText ?? ""}:${valuesOf(beforeTree)}` : "";
      await sky.click({ app: appId, x: 40, y: 40, mouse_button: "left", click_count: 1 });
      const afterTree = await readTree(sky, appId);
      if (!beforeTree || !afterTree) return;
      const after = `${afterTree.focusedIndex ?? ""}:${afterTree.selectedText ?? ""}:${valuesOf(afterTree)}`;
      const focused = (afterTree.nodes ?? []).find((node) => node.index === afterTree.focusedIndex);
      const focusedText = focused && /text|area|field/i.test(String(focused.role ?? ""));
      if (after === before && !focusedText) {
        throw new Error("click did not change focus, selection, or an accessibility value");
      }
    });
    await record(results, "scroll", async () => {
      await sky.type_text({ app: appId, text: "opensky-scroll-line\n".repeat(80) });
      const before = scrollBarValue(await readTree(sky, appId));
      const direction = before != null && before >= 0.5 ? "up" : "down";
      await sky.scroll({ app: appId, x: 40, y: 40, direction, pages: 0.25 });
      const after = scrollBarValue(await readTree(sky, appId));
      if (scrollMoved(before, after) === "unchanged") {
        throw new Error("scroll did not move the scroll bar");
      }
    });
    await record(results, "drag", async () => {
      await sky.drag({ app: appId, from_x: 30, from_y: 30, to_x: 80, to_y: 50 });
    });
    await record(results, "paste", async () => {
      const before = await sky.backend.clipboardGet();
      await sky.paste({ app: appId, text: pasted, format: "text" });
      const after = await sky.backend.clipboardGet();
      if (after.text !== before.text) throw new Error("clipboard was not restored");
      const snapshot = await readTree(sky, appId);
      if (snapshot && !valuesOf(snapshot).includes(pasted)) {
        throw new Error("paste did not appear in an accessibility value");
      }
    });
    await record(results, "set_value", async () => {
      const snapshot = await sky.backend.tree({ id: appId });
      const node = valueTarget(snapshot.nodes);
      if (!node) throw new Error("no settable text element");
      await sky.set_value({ app: appId, element_index: node.index, value: written });
      const again = await sky.backend.tree({ id: appId });
      const updated = (again.nodes ?? []).find((item) => item.index === node.index);
      if (String(updated?.value ?? "") !== written) throw new Error("set_value did not change the accessibility value");
    });
    await record(results, "select_text", async () => {
      const snapshot = await sky.backend.tree({ id: appId });
      const node = (snapshot.nodes ?? []).find((item) => String(item.value ?? "").includes(written));
      if (!node) throw new Error("set marker was not in a value");
      const selected = await sky.select_text({ app: appId, element_index: node.index, text: written });
      if (selected?.start == null || selected?.end == null) throw new Error("select_text did not return a range");
      const again = await sky.backend.tree({ id: appId });
      if (!String(again.selectedText ?? "").includes(written)) {
        throw new Error("select_text did not change the accessibility selection");
      }
    });
    try {
      const secondarySnapshot = await sky.backend.tree({ id: appId });
      const secondaryNode = (secondarySnapshot.nodes ?? []).find((item) => (item.actions ?? []).length);
      if (!secondaryNode) {
        results.push({
          id: "perform_secondary_action",
          status: "inconclusive",
          detail: "TextEdit exposed no secondary action",
        });
      } else {
        await record(results, "perform_secondary_action", async () => {
          await sky.perform_secondary_action({
            app: appId,
            element_index: secondaryNode.index,
            action: secondaryNode.actions[0],
          });
        });
      }
    } catch (error) {
      results.push({ id: "perform_secondary_action", status: "fail", detail: errorMessage(error) });
    }
    await record(results, "turn_ended", async () => {
      const result = await sky.turnEnded({ hook_event_name: "Stop", session_id: "parity", turn_id: "1" });
      if (result.turn_id !== "1") throw new Error("turn id was not echoed");
    });
  } catch (error) {
    results.push({ id: "run", status: "fail", detail: errorMessage(error) });
  } finally {
    try {
      await sky.backend?.close?.();
    } catch (error) {
      results.push({ id: "close", status: "fail", detail: errorMessage(error) });
    }
  }
  results.push({
    id: "cleanup",
    status: "note",
    detail: `TextEdit may still show ${typed}, ${pasted}, or ${written}. Delete that text if you do not want to keep it. This script does not close your other documents.`,
  });
  return results;
}

async function runReference(codexPath, outDir) {
  const { existsSync } = await import("node:fs");
  if (!existsSync(codexPath)) {
    return [{ id: "codex", status: "not_run", detail: `Bundled codex was not found at ${codexPath}` }];
  }
  const workdir = path.join(outDir, "parity-work");
  const rawDir = path.join(outDir, "reference");
  await mkdir(workdir, { recursive: true });
  await mkdir(rawDir, { recursive: true });
  await runCommand("git", ["init"], workdir).catch(() => {});
  const discovery = [];
  for (const args of [["--version"], ["plugin", "list"], ["exec", "--help"]]) {
    const result = await runCommand(codexPath, args, workdir, { timeoutMs: 20000, allowFail: true });
    discovery.push({ args, code: result.code, stdout: clip(result.stdout), stderr: clip(result.stderr) });
  }
  const cases = [];
  for (const [id, instruction] of TASKS) {
    const marker = `opensky-${id}-${Date.now()}`;
    const lastMessage = path.join(workdir, `${id}-last.txt`);
    const prompt = taskPrompt(id, instruction, marker);
    const args = codexExecArgs({ workdir, lastMessage, prompt });
    const forbidden = args.some((arg) => /token|authorization|api[_-]?key/i.test(arg));
    if (forbidden) {
      cases.push({ id, status: "fail", detail: "refusing to pass a credential-looking argument" });
      continue;
    }
    const result = await runCommand(codexPath, args, workdir, {
      timeoutMs: Number(process.env.OPENSKY_REFERENCE_TIMEOUT_MS ?? 180000),
      allowFail: true,
      env: referenceEnv(),
    });
    let last = "";
    try {
      last = await (await import("node:fs/promises")).readFile(lastMessage, "utf8");
    } catch {
      last = "";
    }
    const observed = await observeTextEdit(marker);
    const rawPath = path.join(rawDir, `${id}.jsonl`);
    await writeFile(rawPath, result.stdout ?? "");
    const judged = judgeReferenceCase({
      id,
      exitCode: result.code,
      stdout: result.stdout,
      lastMessage: last,
      observed,
    });
    cases.push({
      id,
      status: judged.status,
      exitCode: result.code,
      observed,
      claimed: judged.claimed,
      raw: rawPath,
      lastMessage: clip(last),
      stderr: clip(result.stderr),
    });
  }
  return [{ id: "discovery", status: "note", discovery }, ...cases];
}

async function observeTextEdit(marker) {
  let sky;
  try {
    const { createSky } = await import("../src/sky.mjs");
    sky = await createSky({ backendName: "macos" });
    const state = await sky.get_app_state({ app: "TextEdit" });
    return String(state.text ?? "").includes(marker);
  } catch {
    return false;
  } finally {
    try {
      await sky?.backend?.close?.();
    } catch {
      // The helper may already be gone.
    }
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function record(results, id, fn) {
  try {
    await fn();
    results.push({ id, status: "pass" });
  } catch (error) {
    results.push({ id, status: "fail", detail: errorMessage(error) });
  }
}

async function finish(report, outDir, code) {
  const { writeFile } = await import("node:fs/promises");
  const jsonPath = path.join(outDir, "parity-report.json");
  const markdownPath = path.join(outDir, "parity-report.md");
  await writeFile(jsonPath, JSON.stringify(report, null, 2));
  await writeFile(markdownPath, render(report));
  console.log(markdownPath);
  return code;
}

function render(report) {
  const lines = [
    "# macOS parity report",
    "",
    `Generated ${report.generatedAt} on ${report.platform}.`,
    "",
    `Codex binary: \`${report.codexPath}\`.`,
    "",
  ];
  if (report.permissions) {
    lines.push("## Permissions", "");
    lines.push(`Accessibility trusted: ${report.permissions.accessibility}.`);
    lines.push(`Screen Recording allowed: ${report.permissions.screenRecording}.`);
    lines.push("");
    for (const step of report.permissions.steps) lines.push(`- ${step}`);
    lines.push("");
  }
  lines.push("## Our backend", "");
  lines.push(table(report.ours));
  lines.push("", "## Reference Codex CLI", "");
  lines.push(table(report.reference));
  lines.push("", "## Notes", "");
  for (const note of report.notes) lines.push(`- ${note}`);
  lines.push("");
  return lines.join("\n");
}

function table(rows) {
  if (!rows?.length) return "No rows.";
  const lines = ["| Id | Status | Detail |", "| --- | --- | --- |"];
  for (const row of rows) {
    const detail = (row.detail ?? row.lastMessage ?? "").replaceAll("|", "\\|").split("\n")[0];
    lines.push(`| ${row.id} | ${row.status} | ${detail} |`);
  }
  return lines.join("\n");
}

function parseFlags(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next == null || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      index += 1;
    }
  }
  return out;
}

function clip(value) {
  return String(value ?? "").slice(0, 2000);
}

function runCommand(command, args, cwd, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, options.timeoutMs ?? 60000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: options.allowFail ? 127 : 1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const code = await runMacParity(process.argv.slice(2));
  process.exit(code);
}
