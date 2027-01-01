// What an agent reads about a permission, password or security question of the system that is open. The driver says where it lies, what it asks (its title,
// its text and its buttons, as accessibility tells them) and whether keys are held back while it is open. Only the person answers it, and it stops nothing
// but presses on it and those keys.

const TELL = "Tell the person only if it stands in the way of the task: what it asks, and which answer you need.";

/** Quoted, since an app may have written a part of it. */
function says({ asks, buttons = [] }) {
  if (!asks && !buttons.length) return "; its text can't be read";
  return `${asks ? `: ${JSON.stringify(asks)}` : ""}${buttons.length ? ` (buttons: ${buttons.map((one) => JSON.stringify(one)).join(", ")})` : ""}`;
}

/** For a caption or an answer. `place` says where each one is, as "lies over it at [1,2,3,4]". Empty where there is none. */
export function questionsOpen(questions, place) {
  if (!questions?.length) return "";
  const keys = questions.some((one) => one.keys);
  return `${questions.map((one) => ` A question of the system ${place(one)}${says(one)}.`).join("")} Only the person answers it. Go on with your own work beside it: only presses on it${keys ? ", and keys while it is open," : ""} are refused. ${TELL}`;
}

/** For an act that would have landed on it. */
export function questionRefusal(question, at) {
  return `A question of the system is there${at ? `, at ${at}` : ""}${says(question)}. Only the person answers it. Nothing was done. Go on with your own work beside it. ${TELL}`;
}
