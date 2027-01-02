// When the page looks at the Hub without being asked: when it comes back to the front, and once a minute while it is
// there. A hidden page asks for nothing.

import type { Reader } from "./reader.ts";

export const EVERY_MS = 60_000;
type Page = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;

/** Returns what ends it. */
export function checkWhileOpen(reader: Pick<Reader, "check" | "poll" | "lookedAt">, page: Page = document): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  const plan = (ms: number) => {
    clearTimeout(timer);
    if (!ended && page.visibilityState === "visible") timer = setTimeout(() => void turn(), ms);
  };
  async function turn(): Promise<void> {
    // The user, or the way back to the page, may have asked since. A clock that was set back must not stop the checks.
    const since = Date.now() - reader.lookedAt();
    if (since >= 0 && since < EVERY_MS) return plan(EVERY_MS - since);
    await reader.poll();
    plan(EVERY_MS);
  }
  const seen = () => {
    if (page.visibilityState === "visible") void reader.check();
    plan(EVERY_MS);
  };
  page.addEventListener("visibilitychange", seen);
  plan(EVERY_MS);
  return () => {
    ended = true;
    clearTimeout(timer);
    page.removeEventListener("visibilitychange", seen);
  };
}
