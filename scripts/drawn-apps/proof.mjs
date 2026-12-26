// The event itself records which window received the press and whether it had focus.
export function matchedPress(events, where, window) {
  const active = where === "front";
  return events.find((line) => line.event === 1 && line.window === window && line.active === active && line.key === active);
}

export function pawnResult(before, after, file) {
  const square = (name) => new RegExp(`button ${name}\\b`);
  if (!square("white pawn, " + file + "2").test(before) || !square(file + "4").test(before)) {
    return "not proven (unexpected starting board)";
  }
  return square(file + "2").test(after) && square("white pawn, " + file + "4").test(after)
    ? "yes" : "not proven (move not observed)";
}
