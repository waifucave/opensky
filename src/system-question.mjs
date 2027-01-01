import { createHash } from "node:crypto";

// What an agent reads about a permission, password or security question of the system that is open. The driver says where it lies, what it asks (its title,
// its text and its buttons, as accessibility tells them) and whether keys are held back while it is open. Only the person answers it, and it stops nothing
// but presses on it and those keys.
//
// Where the host takes it (`kind: "question"`, access.mjs) and for the sessions it names, an agent can ask for the answer: `cua.systemQuestion(ref, { wants,
// why })`. The host shows the person a card, or says that this session may answer such questions itself. OpenSky keeps no such answer, and a script can press
// nothing on a question: the press comes from the host's own word alone. `may` is the driver's: a question with a field for a password, one of Touch ID and
// one that can't be read whole are never asked about.

const TELL = "Tell the person only if it stands in the way of the task: what it asks, and which answer you need.";

/** What one is called in a call: its window, and what it says. The same window with other words is another question. */
export function questionRef({ id, pid, program, words, buttons }) {
  return `${id}-${createHash("sha256").update(JSON.stringify([pid, program, words, buttons])).digest("hex").slice(0, 8)}`;
}

/** What the driver compares before it presses. */
export function questionShown({ id, pid, program, words, buttons }) {
  return { id, pid, program, words, buttons: [...buttons] };
}

/** Quoted, since an app may have written a part of it. */
function says({ asks, buttons = [] }) {
  if (!asks && !buttons.length) return "; its text can't be read";
  return `${asks ? `: ${JSON.stringify(asks)}` : ""}${buttons.length ? ` (buttons: ${buttons.map((one) => JSON.stringify(one)).join(", ")})` : ""}`;
}

/** How to go on with them: for a session that may ask, the call; otherwise, and for one that is answered at the computer alone, its own words to the person. */
function goOn(questions, asks) {
  const open = asks ? questions.filter((one) => one.may) : [];
  if (!open.length) return TELL;
  const calls = open.map((one) => `\`await cua.systemQuestion(${JSON.stringify(questionRef(one))}, { wants: "...", why: "..." })\``);
  return `If it stands in the way of the task, ask for its answer: ${calls.join(" or ")}. \`wants\` is the button you need, \`why\` is one sentence for the person, in their language.`;
}

/** For a caption or an answer. `place` says where each one is, as "lies over it at [1,2,3,4]". `asks`: the session may ask for an answer. Empty where there is none. */
export function questionsOpen(questions, place, asks = false) {
  if (!questions?.length) return "";
  const keys = questions.some((one) => one.keys);
  return `${questions.map((one) => ` A question of the system ${place(one)}${says(one)}.`).join("")} Only the person answers it. Go on with your own work beside it: only presses on it${keys ? ", and keys while it is open," : ""} are refused. ${goOn(questions, asks)}`;
}

/** For an act that would have landed on it. */
export function questionRefusal(question, at) {
  return `A question of the system is there${at ? `, at ${at}` : ""}${says(question)}. Only the person answers it. Nothing was done. Go on with your own work beside it. ${TELL}`;
}

/** A refusal, the driver's too, with how this session can ask. */
export function withAsking(text, questions) {
  return text.includes(TELL) ? text.replace(TELL, () => goOn(questions, true)) : text;
}

/** What became of a press, for the session that was let answer by itself: what was asked and which button, in its transcript. */
export function pressedText(question, button, end) {
  const asked = `The system asked ${JSON.stringify(question.asks)}.`;
  const press = JSON.stringify(button);
  if (end === "pressed") return `${asked} ${press} was pressed, and the question is gone. Look again and go on.`;
  if (end === "stands") return `${asked} ${press} was pressed once and the question still stands: the system wants this one pressed at the computer itself. Don't try it again; tell the person in one line what it asks and which answer you need.`;
  return `${asked} ${NOT_PRESSED[end] ?? NOT_PRESSED.changed} Nothing was pressed.`;
}
const NOT_PRESSED = {
  gone: "It is no longer open.",
  changed: "It is not the same any more: read it again with `cua.systemQuestion()`.",
  covered: "Another window lies over its button.",
  locked: "The computer is locked.",
};
