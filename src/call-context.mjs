import { AsyncLocalStorage } from "node:async_hooks";
import { SkyError } from "./errors.mjs";

// Host requests can outlive the worker that made them. Follow the originating call
// across awaits, including while a new worker serves another session.
export const calls = new AsyncLocalStorage();

export function refuseStopped() {
  if (calls.getStore()?.stopped) throw new SkyError("stopped", "This call was stopped. Nothing more was done.");
}

export function checkBrowserStep(method, params) {
  if (method === "Input.dispatchKeyEvent" && params.type === "keyUp") return;
  if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") return;
  refuseStopped();
}
