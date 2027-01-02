// The phone page while it stays open: it looks for news by itself, seldom, and never in the way of the user. Invented data only.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PhoneOverview } from "../shared/phoneResearch.ts";
import { createReader } from "../web/src/phoneResearch/reader.ts";
import { checkWhileOpen, EVERY_MS } from "../web/src/phoneResearch/whileOpen.ts";

const A = "aaaaaaaa-0000-4000-8000-000000000001", B = "bbbbbbbb-0000-4000-8000-000000000002", C = "cccccccc-0000-4000-8000-000000000003";
const [G1, G2] = ["1".repeat(64), "2".repeat(64)] as const;

beforeEach(() => void vi.useFakeTimers({ now: new Date(2031, 4, 20) }));
afterEach(() => void vi.useRealTimers());
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

class Page extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  turn(to: DocumentVisibilityState) {
    this.visibilityState = to;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

async function setup(projects = [A]) {
  const hub = {
    notes: ["A first thought"], version: 1, status: 200, grant: G1, titles: { [A]: "Tides", [B]: "Ovens", [C]: "Kites" } as Record<string, string>,
    grants: {} as Record<string, string>, refused: new Set<string>(),
  };
  const asked: string[] = [], held: { path: string; go: () => void }[] = [], hold = new Set<string>();
  const reader = createReader(async (input, init = {}) => {
    const path = String(input).replace("/phone/research/api/projects", "");
    asked.push(path);
    const [, id = "", , item] = path.split("/");
    const headers = { etag: `"v${hub.version}"`, "x-atlas-research-access": hub.grants[id] ?? hub.grant };
    const overview = (): PhoneOverview => ({
      format: 1, project: id, title: hub.titles[id]!,
      copy: { copiedAt: 1, omitted: 0, current: true, records: [], notes: hub.notes.map((title, i) => ({ id: `note-${i}`, title })) }, sync: { laptopSeenAt: null, stale: null },
    });
    const res = path === "" ? Response.json({ projects })
      : hub.status !== 200 || hub.refused.has(id) ? new Response("{}", { status: hub.refused.has(id) ? 403 : hub.status })
      : item === undefined ? Response.json(overview(), { headers })
      : new Headers(init.headers).get("if-match") !== headers.etag ? new Response("{}", { status: 412, headers })
      : Response.json({ format: 1, id: item, text: `${item} in v${hub.version}` }, { headers });
    if (hold.has(path)) await new Promise<void>((go, stop) => {
      held.push({ path, go });
      init.signal?.addEventListener("abort", () => stop(new DOMException("stopped", "AbortError")));
    });
    return res;
  });
  await reader.start();
  await reader.open("current");
  asked.length = 0;
  const page = new Page();
  const stop = checkWhileOpen(reader, page as unknown as Document);
  return { hub, reader, asked, held, hold, page, stop };
}

describe("a page that stays open", () => {
  it("offers a note that was saved meanwhile, within a minute, and leaves the screen as it is", async () => {
    const { hub, reader } = await setup();
    Object.assign(hub, { notes: ["A first thought", "밤에는 센서가 느려진다"], version: 2 });
    await wait(EVERY_MS - 1);
    expect(reader.get().newer).toBe(false);
    await wait(1);
    expect(reader.get()).toMatchObject({ newer: true, busy: false, view: { version: '"v1"' }, items: { current: { state: "ready", text: "current in v1" } } });
    expect(reader.get().view!.overview.copy.notes).toHaveLength(1);
    await reader.refresh();
    expect(reader.get().view!.overview.copy.notes[1]!.title).toBe("밤에는 센서가 느려진다");
  });

  it("asks once a minute, and for at most one other title", async () => {
    const { asked, stop } = await setup([A, B, C]);
    await wait(4 * EVERY_MS);
    expect(asked).toEqual([`/${A}`, `/${B}`, `/${A}`, `/${C}`, `/${A}`, `/${B}`, `/${A}`, `/${C}`]);
    stop();
    await wait(3 * EVERY_MS);
    expect(asked).toHaveLength(8);
  });

  it("asks for nothing while it is hidden, and once when it comes back", async () => {
    const { asked, page } = await setup();
    page.turn("hidden");
    await wait(10 * EVERY_MS);
    expect(asked).toEqual([]);
    page.turn("visible");
    await wait(EVERY_MS - 1);
    expect(asked).toEqual([`/${A}`]);
    await wait(1);
    expect(asked).toHaveLength(2);
  });

  it("waits a whole minute after the user looked", async () => {
    const { reader, asked } = await setup();
    await wait(EVERY_MS - 5_000);
    await reader.refresh();
    await wait(EVERY_MS - 1);
    expect(asked).toHaveLength(1);
    await wait(1);
    expect(asked).toHaveLength(2);
  });

  it("goes on after the clock was set back", async () => {
    const { asked } = await setup();
    vi.setSystemTime(new Date(2031, 4, 19));
    await wait(EVERY_MS);
    expect(asked).toHaveLength(1);
  });

  it("drops everything when access is lost, and then asks no more", async () => {
    const { hub, reader, asked } = await setup();
    hub.status = 403;
    await wait(EVERY_MS);
    expect(reader.get()).toMatchObject({ phase: "ended", why: "access", view: null, items: {}, names: {} });
    await wait(5 * EVERY_MS);
    expect(asked).toHaveLength(1);
  });

  it("drops the old texts when access was given anew", async () => {
    const { hub, reader } = await setup();
    Object.assign(hub, { grant: G2, titles: { [A]: "Harbours" } });
    await wait(EVERY_MS);
    expect(reader.get()).toMatchObject({ newer: false, items: {}, view: { overview: { title: "Harbours" } }, names: { [A]: "Harbours" } });
  });

  it("finds a lost or new grant of another project in its turn", async () => {
    const { hub, reader } = await setup([A, B, C]);
    hub.refused.add(B);
    hub.grants[C] = G2;
    hub.titles[C] = "Dragons";
    await wait(2 * EVERY_MS);
    expect(reader.get()).toMatchObject({ projects: [A, C], names: { [A]: "Tides", [C]: "Dragons" }, items: { current: { state: "ready" } } });
    expect(JSON.stringify(reader.get())).not.toMatch(/Ovens|Kites/);
  });

  it("keeps the texts while the Hub is away, and takes the line away when it is back", async () => {
    const { hub, reader } = await setup();
    hub.status = 503;
    await wait(EVERY_MS);
    expect(reader.get()).toMatchObject({ away: true, items: { current: { state: "ready" } } });
    hub.status = 200;
    await wait(EVERY_MS);
    expect(reader.get().away).toBe(false);
  });
});

describe("beside another request", () => {
  it("skips its turn while the user waits for the newer copy", async () => {
    const { hub, reader, asked, held, hold } = await setup();
    hub.version = 2;
    await wait(EVERY_MS);
    hold.add(`/${A}`);
    const taking = reader.refresh();
    const before = asked.length;
    await reader.poll();
    expect(asked).toHaveLength(before);
    held[0]!.go();
    await taking;
    expect(reader.get()).toMatchObject({ newer: false, busy: false, view: { version: '"v2"' } });
  });

  it("gives way to the user at once", async () => {
    const { hub, reader, asked, held, hold } = await setup();
    hold.add(`/${A}`);
    await wait(EVERY_MS);
    expect([asked.length, reader.get().busy]).toEqual([1, false]);
    hub.version = 2;
    const taking = reader.refresh();
    expect(asked).toHaveLength(2);
    held[1]!.go();
    await taking;
    expect(reader.get()).toMatchObject({ view: { version: '"v2"' } });
  });

  it("does not stop a text that is on its way, and the user can open one meanwhile", async () => {
    const { reader, asked, held, hold } = await setup();
    hold.add(`/${A}/items/note-0`);
    const opening = reader.open("note-0");
    await wait(10_000);
    await reader.poll();
    held[0]!.go();
    await opening;
    expect(reader.get().items["note-0"]).toEqual({ state: "ready", text: "note-0 in v1" });
    expect(asked).toEqual([`/${A}/items/note-0`, `/${A}`]);
  });

  it("does not open a page again that waits for the user", async () => {
    const { hub, reader, asked } = await setup();
    hub.grant = G2;
    await reader.open("note-0");
    expect(reader.get().blank).toBe("regranted");
    const before = asked.length;
    await wait(3 * EVERY_MS);
    expect([reader.get().blank, asked.length]).toEqual(["regranted", before]);
  });

  it("leaves the reason for an empty page there while it looks", async () => {
    const { hub, reader, held, hold } = await setup();
    hub.status = 404;
    await wait(EVERY_MS);
    expect(reader.get().blank).toBe("none");
    hub.status = 200;
    hold.add(`/${A}`);
    await wait(EVERY_MS);
    expect(reader.get().blank).toBe("none");
    held[0]!.go();
    await wait(0);
    expect(reader.get()).toMatchObject({ blank: null, view: { version: '"v1"' } });
  });
});
