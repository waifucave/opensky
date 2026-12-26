export function readyToRead(text, label, windows, shows) {
  if (text.split("\n").length <= 3 || (shows && !shows.test(text))) return false;
  // A fresh profile can first expose a separate startup window. Even in the
  // correct window the toolbar can precede the document's own elements.
  if (windows && label === "Chrome") {
    return /^Window: "OpenSky page\b/.test(text) && /(?:field|entry|area)[^\n]*Name/.test(text) && /button Save/.test(text);
  }
  return true;
}
