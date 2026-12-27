// The Mac's part of the proof. Everything is opened behind the person's window, with files and profiles of this run's own.
// An app the person already has open is left alone, and only what this run started is quit.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createMacosBackend } from "../../src/backends/macos.mjs";

const quiet = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
const pids = (...args) => { try { return execFileSync("pgrep", args, quiet).split("\n").filter(Boolean).map(Number); } catch { return []; } };

// A two-page PDF with a line of text on each page.
function pdf(lines) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${lines.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${lines.length} >>`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  for (const [i, line] of lines.entries()) {
    const text = `BT /F1 28 Tf 60 700 Td (${line}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`, `<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
  }
  let body = "%PDF-1.4\n";
  const at = objects.map((object, i) => { const start = body.length; body += `${i + 1} 0 obj\n${object}\nendobj\n`; return start; });
  const table = body.length;
  return `${body}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`;
}

export async function macApps({ sky, store, js, row, app, must, pause, start, here, out, files, note, page, personFile, steps, FIND, only, GUIDE_BROWSER, refused, told, hearsFree }) {
  const wanted = (name) => !only || only.includes(name);
  const open = (...args) => execFileSync("open", ["-g", ...args]);
  const running = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const quit = async (list) => {
    if (!list.length) return;
    writeFileSync(`${personFile}.quit`, list.join(" "));
    for (let turn = 0; turn < 24 && list.some(running); turn += 1) await pause(250);
    for (const pid of list.filter(running)) { console.log(`  ${pid} did not quit and is ended`); process.kill(pid, "SIGTERM"); }
  };
  const mine = async (name, run) => {
    if (!wanted(name)) return;
    if (pids("-x", name).length) { console.log(`== ${name}: already open, left alone`); return; }
    try { await run(); } finally { await quit(pids("-x", name)); }
  };
  const list = async () => (await js("nodeRepl.write(await list());")).text;

  await mine("TextEdit", async () => {
    open("-a", "TextEdit", note);
    await app("TextEdit", "TextEdit", { ready: 3000, shows: /alpha beta/, steps: [...steps.editor,
      ["a second read shows only what changed", "background", async () => {
        const whole = (await list()).length;
        await js("nodeRepl.write((await app.getAXState({ emit: false })).slice(0, 1)); await app.typeText('Z');");
        const { text } = await js("nodeRepl.write(await app.getAXState({ emit: false }));");
        must(/^\s*[~+]/m.test(text), `no change marks: ${text.slice(0, 200)}`);
        must(text.length < whole, `${text.length} characters against ${whole}`);
        return `${text.length} characters instead of ${whole}`;
      }],
      ["the app opens another window: the next read is that window", "read", async () => {
        open("-a", "TextEdit", path.join(files, "second.txt"));
        await pause(2000);
        const text = await list();
        must(/second/.test(text), text.slice(0, 300));
        return "second.txt is read";
      }],
      ["the app quits: the next act says so, and nothing is opened", "read", async () => {
        await quit(pids("-x", "TextEdit"));
        let said = "";
        try { await js("await app.typeText('late');"); } catch (error) { said = error.message; }
        must(said, "the act went through");
        await pause(1000);
        must(pids("-x", "TextEdit").length === 0, `it was opened again; the act said: ${said}`);
        return said;
      }],
      ["asked for again, it opens in the background without a new card", "read", async () => {
        const cards = store.cards.length;
        await js("globalThis.app = await cua.getApp('TextEdit');");
        must(pids("-x", "TextEdit").length === 1, "it did not open");
        must(store.cards.length === cards, "another card");
        return "open again, no new card";
      }],
      ["three windows: typing goes to the one that was read", "background", async () => {
        await quit(pids("-x", "TextEdit"));
        const names = ["one", "two", "three"];
        for (const name of names) writeFileSync(path.join(files, `${name}.txt`), `${name} words\n`);
        open("-a", "TextEdit", ...names.map((name) => path.join(files, `${name}.txt`)));
        await pause(2500);
        const { text } = await js("globalThis.app = await cua.getApp('TextEdit');");
        const read = /(\w+) words/.exec(text)?.[1];
        must(names.includes(read), `none of the three is read: ${text.slice(0, 200)}`);
        await js(`${FIND} await app.click(lineOf(await list(), /text entry area/)); await app.typeText('X');`);
        const after = await list();
        must(new RegExp(`Window: "${read}`).test(after) && new RegExp(`X\\w* ?words|${read}[^\\n]*X|X[^\\n]*${read}`).test(after), `read ${read}, typed into: ${after.slice(0, 300)}`);
        return `${read}.txt was read and has the text`;
      }],
    ] });
  });

  await mine("Calculator", () => app("Calculator", "Calculator", { steps: [["add on its keys", "background", async () => {
    const { text } = await js("await app.typeText('12+30='); await new Promise((done) => setTimeout(done, 400)); nodeRepl.write(await list());");
    must(/42/.test(text), "42 is not on the display");
    return "42 is on the display";
  }], ["press its buttons", "background", async () => {
    const { text } = await js(`${FIND} for (const name of [/ID: (AllClear|Clear)/, /ID: Seven/, /button Multiply/, /ID: Six/, /button Equals/]) await app.click(lineOf(await list(), name)); await new Promise((done) => setTimeout(done, 400)); nodeRepl.write(await list());`);
    must(/42/.test(text), `42 is not on the display: ${text.slice(0, 300)}`);
    return "7 x 6 is 42";
  }]] }));

  if (wanted("Finder")) {
    open(files);
    await app("Finder", "Finder", { ready: 2000, shows: /second/, steps: [["select a file", "background", async () => {
      // Finder's own status line says what is selected.
      const { text } = await js(`${FIND} await app.click(lineOf(await list(), /note\\.txt/)); await new Promise((done) => setTimeout(done, 600)); nodeRepl.write(await list());`);
      const status = text.split("\n").find((line) => /statusBarText/.test(line)) ?? "";
      must(/1 (of|de) \d/.test(status), `the status line says: ${status.trim()}`);
      must(/^\s*\d+ outline row \([^)]*selected/m.test(text), "the list does not show the row as selected");
      return status.trim().replace(/^\d+ /, "");
    }], ["select another file by its picture", "background", async () => {
      const { text } = await js(`${FIND} const lines = (await list()).split("\\n"); const at = lines.findIndex((line) => /second\\.txt/.test(line)); await app.click(lineOf(lines.slice(at).join("\\n"), /image/)); await new Promise((done) => setTimeout(done, 600)); nodeRepl.write(await list());`);
      const rows = text.split("\n").filter((line) => /outline row|(note|second)\.txt/.test(line)).map((line) => line.trim());
      const row = rows[rows.findIndex((line) => /second\.txt/.test(line)) - 1] ?? "";
      must(/selected/.test(row), `the row of second.txt says: ${row}`);
      return "second.txt is selected";
    }], ["one click at a point selects a file and does not open it", "background", async () => {
      const editors = pids("-x", "TextEdit").length;
      const node = sky.trees.get("com.apple.finder").nodes.find((item) => item.value === "note.txt");
      const { text } = await js(`await app.click([${node.bounds.x + 12}, ${node.bounds.y + Math.round(node.bounds.height / 2)}]); await new Promise((done) => setTimeout(done, 1200)); nodeRepl.write(await list());`);
      const lines = text.split("\n");
      const row = lines[lines.findIndex((line) => /note\.txt/.test(line)) - 2] ?? "";
      must(/selected/.test(row), `the row of note.txt says: ${row}`);
      must(pids("-x", "TextEdit").length === editors, "the file was opened");
      return "note.txt is selected, nothing opened";
    }]] });
    // The Finder stays; this run's window goes, and only when it is the one in hand.
    await js(`${FIND} const shown = await list(); if (/second/.test(shown)) await app.click(lineOf(shown, /close button/));`).catch((error) => console.log(`the Finder window stays open: ${error.message}`));
  }

  await mine("Preview", async () => {
    const file = path.join(files, "pages.pdf");
    writeFileSync(file, pdf(["First page words", "Second page words"]));
    open("-a", "Preview", file);
    await app("Preview", "Preview", { ready: 3000, shows: /pages/, steps: [["zoom with a shortcut", "background", async () => {
      const size = async () => { const { pictures } = await js("await app.getScreenshot();"); return pictures[0].data; };
      const before = await size();
      await js("await app.pressKey('super+plus'); await new Promise((done) => setTimeout(done, 900));");
      const after = await size();
      writeFileSync(path.join(out, "Preview-zoomed.png"), Buffer.from(after, "base64"));
      must(before !== after, "the picture did not change");
      return "the page is larger";
    }]] });
  });

  await mine("Google Chrome", async () => {
    open("-n", "-a", "Google Chrome", "--args", `--user-data-dir=${path.join(out, "chrome-profile")}`, "--no-first-run", "--no-default-browser-check", `file://${page}`);
    await app("Chrome", GUIDE_BROWSER, { ready: 8000, steps: [...steps.web, ...steps.ownTab], shows: /OpenSky page/ });
    await refused("Chrome", GUIDE_BROWSER);
  });

  await mine("Safari", async () => {
    open("-a", "Safari", page);
    await app("Safari", "Safari", { ready: 6000, steps: steps.web, shows: /OpenSky page/ });
    // Only the page of this run is closed.
    await js(`if (/OpenSky page/.test(await list())) await app.pressKey('super+w');`).catch((error) => console.log(`the Safari page stays open: ${error.message}`));
    await pause(800);
  });

  if (wanted("Visual Studio Code") && existsSync("/Applications/Visual Studio Code.app")) {
    const profile = path.join(out, "code-profile");
    if (pids("-f", "/Visual Studio Code.app/Contents/MacOS/").length) console.log("== Visual Studio Code: already open, left alone");
    else {
      mkdirSync(path.join(profile, "User"), { recursive: true });
      writeFileSync(path.join(profile, "User", "settings.json"), JSON.stringify({ "workbench.startupEditor": "none", "security.workspace.trust.enabled": false, "telemetry.telemetryLevel": "off", "update.mode": "none", "chat.disableAIFeatures": true, "extensions.autoUpdate": false, "extensions.autoCheckUpdates": false }));
      const text = path.join(files, "code.txt");
      writeFileSync(text, "alpha beta\n");
      open("-n", "-a", "Visual Studio Code", "--args", `--user-data-dir=${profile}`, `--extensions-dir=${path.join(out, "code-extensions")}`, text);
      try {
        await app("Visual Studio Code", "Visual Studio Code", { ready: 9000, shows: /code\.txt/, steps: [["type into the editor and save", "background", async () => {
          await js(`${FIND} await app.click(lineOf(await list(), /text entry area/)); await app.pressKey('super+Up'); await app.typeText('typed '); await app.pressKey('super+s');`);
          await pause(1200);
          const saved = readFileSync(text, "utf8");
          must(saved.startsWith("typed alpha"), `the file holds: ${saved}`);
          return "the saved file starts with the typed text";
        }]] });
      } finally { await quit(pids("-f", `user-data-dir=${profile}`)); }
    }
  }

  if (!wanted("Plain")) return;
  // A program without a bundle: known by its path. It also stands for the app the person is working in.
  const program = path.join(out, "Plain");
  const said = path.join(out, "plain.txt");
  rmSync(said, { force: true });
  execFileSync("swiftc", ["-o", program, path.join(here, "plain.swift")]);
  const child = start(program, [said]);
  const forward = async () => { writeFileSync(`${said}.front`, ""); await pause(1500); };
  const field = () => readFileSync(said, "utf8");
  // Another copy of the helper stands for the person's own hands: what it sends is not the first one's input.
  const hands = createMacosBackend({ socket: `${process.env.OPENSKY_HELPER_SOCKET}.hands`, dataDir: path.join(out, "hands") });
  mkdirSync(path.join(out, "hands"), { recursive: true });
  // The person stops for this long before the next act of the test, so that one row does not count into the next.
  const rest = () => pause(1500);
  try {
    await app("An app without a bundle id", program, { ready: 2000, shows: /Plain/, steps: [
      ["type into a field", "background", async () => {
        await js(`${FIND} await app.click(lineOf(await list(), /(field|entry|area)[^\\n]*Name/)); await app.typeText('Ada');`);
        await pause(400);
        must(field() === "Ada", `the field holds: ${field()}`);
        return `its id is ${store.cards.at(-1).id.split("/").slice(-1)[0]}, by its path`;
      }],
      ["its password field is not read", "read", async () => {
        const text = await list();
        must(/Secret/.test(text), "the field is not in the list");
        must(!/dummy123|•{3}/.test(text), "its content is in the list");
        return "listed without its content";
      }],
      ["its password field is not typed into", "any", async () => {
        let refused = "";
        try { await js(`${FIND} await app.click(lineOf(await list(), /Secret/)); await app.typeText('more');`); } catch (error) { refused = error.message; }
        must(/password field/.test(refused), `not refused: ${refused}`);
        return "refused";
      }],
      ["a button opens another window: the next read is that window", "background", async () => {
        await js(`${FIND} await app.click(lineOf(await list(), /button Open another/));`);
        await pause(800);
        const text = await list();
        must(/Text of the second window/.test(text), text.slice(0, 300));
        await js(`${FIND} await app.click(lineOf(await list(), /close button/));`);
        await pause(500);
        must(/Name/.test(await list()), "the first window is not read after the second closed");
        return "read, closed, and the first window is back";
      }],
    ] });

    console.log("== The person works in the same app");
    await forward();
    await rest();
    await row("The app in front", "five acts one after another", "background", async () => {
      await js(`${FIND} await app.click(lineOf(await list(), /(field|entry|area)[^\\n]*Name/));`);
      const from = Date.now();
      await js("for (const letter of ['1', '2', '3', '4', '5']) await app.typeText(letter);");
      const took = Date.now() - from;
      await pause(300);
      must(field().endsWith("12345"), `the field holds: ${field()}`);
      must(took < 4000, `they took ${took} ms`);
      return `${took} ms for five`;
    });
    await forward();
    await rest();
    await row("The app in front", "an act waits until the person stops typing", "background", async () => {
      const before = field();
      const typing = (async () => { for (const letter of "person") { await hands.screenInput({ kind: "typeText", text: letter }).catch((error) => { throw new Error(`the person's hands: ${error.message}`); }); await pause(220); } })();
      await pause(250);
      await Promise.all([typing, js("await app.typeText('BOT');")]);
      await pause(400);
      const now = field();
      must(/personBOT/.test(now), `the field held "${before}", now "${now}"`);
      return "the person's word is whole, then the bot's";
    });
    await forward();
    await rest();
    await row("The app in front", "a person who keeps typing keeps the app, and the agent hears when they have stopped", "background", async () => {
      told.busy.length = told.free.length = 0;
      let going = true;
      const typing = (async () => { while (going) { await hands.screenInput({ kind: "typeText", text: "p" }); await pause(220); } })();
      let refused = "";
      await pause(250);
      try { await js("await app.typeText('BOT2');"); } catch (error) { refused = error.message; }
      going = false;
      await typing;
      await pause(400);
      must(/is using/.test(refused) && told.busy.length === 1, refused || "the act went through");
      must(!/BOT2/.test(field()), `the field holds: ${field()}`);
      await hearsFree();
      return refused;
    });
    await rest();
    await row("Foreground mode", "waits while the person types", "foreground", async () => {
      await forward();
      await js("await cua.screen.getState();");
      const typing = (async () => { for (const letter of "hands") { await hands.screenInput({ kind: "typeText", text: letter }); await pause(220); } })();
      await pause(250);
      await Promise.all([typing, js("await cua.screen.typeText('SCREEN');")]);
      await pause(400);
      must(/handsSCREEN/.test(field()), `the field holds: ${field()}`);
      return "the person's word is whole, then the bot's";
    });
    await quit([child.pid]);
    await row("An app without a bundle id", "it quits: the next act says so", "read", async () => {
      let refused = "";
      try { await js("await app.typeText('late');"); } catch (error) { refused = error.message; }
      must(refused, "the act went through");
      return refused;
    });
  } finally {
    await quit([child.pid]);
    await hands.close();
    await quit(pids("-f", `--socket ${process.env.OPENSKY_HELPER_SOCKET}.hands`));
  }

  // MOSS's own window is only looked up by its name; nothing is done in it.
  await row("MOSS's own window", "refused without a card", "read", async () => {
    const cards = store.cards.length;
    let refused = "";
    try { await js("await cua.getApp('MOSS', { emit: false });"); } catch (error) { refused = error.message; }
    must(/off limits/.test(refused), refused || "it was attached");
    must(store.cards.length === cards, "a card was shown");
    return refused;
  });
}
