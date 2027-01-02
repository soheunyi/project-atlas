// The phone page after access was given anew: nothing stays that was loaded under an earlier grant. Invented data only.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PhoneOverview } from "../shared/phoneResearch.ts";
import { PhoneResearch } from "../web/src/phoneResearch/PhoneResearch.tsx";
import { createReader } from "../web/src/phoneResearch/reader.ts";

const A = "aaaaaaaa-0000-4000-8000-000000000001", B = "bbbbbbbb-0000-4000-8000-000000000002", C = "cccccccc-0000-4000-8000-000000000003";
const [G1, G2, G3] = ["1", "2", "3"].map((d) => d.repeat(64)) as [string, string, string];
const NOW = new Date(2031, 4, 20, 15, 0).getTime();
type Project = { title: string; version: string; grant: string | null };

/** A Hub in memory that names a grant in each answer about a project. `hold` keeps answers back, as they were when asked. */
async function setup(first: Partial<Record<string, Partial<Project>>> = {}, start = true) {
  const base: Record<string, Project> = {
    [A]: { title: "Tides", version: "v1", grant: G1 }, [B]: { title: "Ovens", version: "w1", grant: G1 }, [C]: { title: "Kites", version: "x1", grant: G1 },
  };
  for (const [id, more] of Object.entries(first)) Object.assign(base[id]!, more);
  const hub = { projects: base, gone: new Set<string>(), refused: new Set<string>(), down: false, unpinned: false, itemGrant: undefined as string | null | undefined };
  const asked: string[] = [], held: { path: string; go: () => void }[] = [], hold = new Set<string>();
  const answer = (path: string, pinned: string | null): Response => {
    if (hub.down) return new Response("{}", { status: 503 });
    if (path === "") return Response.json({ projects: Object.keys(hub.projects) });
    const [, id = "", , item] = path.split("/");
    if (hub.refused.has(id)) return new Response("{}", { status: 403 });
    const { title, version, grant } = hub.projects[id]!;
    const named = item !== undefined && hub.itemGrant !== undefined ? hub.itemGrant : grant;
    const headers = { etag: `"${version}"`, ...(named === null ? {} : { "x-atlas-research-access": named }) };
    if (hub.gone.has(item ?? id)) return new Response("{}", { status: 404, headers });
    if (item === undefined) {
      const overview: PhoneOverview = {
        format: 1, project: id, title,
        copy: { copiedAt: NOW, omitted: 0, current: true, records: [{ id: "record-1", title: `Record of ${title}`, date: "2031-05-12", significance: "major", superseded: false }], notes: [{ id: "note-1", title: `Note of ${title}` }] },
        sync: { laptopSeenAt: NOW, stale: null },
      };
      return Response.json(overview, { headers });
    }
    if (hub.unpinned) return new Response("{}", { status: 428, headers });
    if (pinned !== `"${version}"`) return new Response("{}", { status: 412, headers });
    return Response.json({ format: 1, id: item, text: `${item} of ${title} under ${grant?.[0]}` }, { headers });
  };
  const reader = createReader(async (input, init = {}) => {
    const path = String(input).replace("/phone/research/api/projects", "");
    asked.push(path);
    const res = answer(path, new Headers(init.headers).get("if-match"));
    // A late answer arrives although the page gave the request up.
    if (hold.has(path)) await new Promise<void>((go) => held.push({ path, go }));
    return res;
  });
  if (start) await reader.start();
  const text = (id: string) => {
    const item = reader.get().items[id];
    return item?.state === "ready" ? item.text : item?.state;
  };
  const html = (startTab?: "History" | "Notes") => renderToStaticMarkup(createElement(PhoneResearch, { reader, now: NOW, startTab }));
  const all = () => JSON.stringify(reader.get()) + html() + html("Notes");
  return { hub, reader, asked, held, hold, text, html, all };
}
const regrant = (hub: { projects: Record<string, Project> }, id: string, grant: string | null, more: Partial<Project> = {}) => Object.assign(hub.projects[id]!, { grant, ...more });
const settle = () => new Promise((ok) => setTimeout(ok, 5));

describe("a new grant of the project on the screen", () => {
  it("replaces all at once when the page comes back, and asks nobody about the newer copy", async () => {
    const { hub, reader, text, all } = await setup();
    await reader.open("current");
    await reader.open("note-1");
    hub.down = true;
    await reader.check();
    expect(text("current")).toBe("current of Tides under 1");
    hub.down = false;
    regrant(hub, A, G2, { title: "Harbours", version: "v2" });
    await reader.check();
    expect(reader.get()).toMatchObject({ newer: false, items: {}, blank: null, away: false, view: { version: '"v2"', overview: { title: "Harbours" } }, names: { [A]: "Harbours", [B]: "Ovens", [C]: "Kites" } });
    expect(all()).not.toContain("Tides");
    await reader.open("current");
    expect(text("current")).toBe("current of Harbours under 2");
  });

  it("drops the texts also when title, version and content are the same", async () => {
    const { hub, reader, asked, text } = await setup();
    await reader.open("current");
    regrant(hub, A, G2);
    await reader.check();
    expect(reader.get()).toMatchObject({ newer: false, items: {}, view: { version: '"v1"', overview: { title: "Tides" } } });
    await reader.open("current");
    expect(asked.filter((p) => p === `/${A}/items/current`)).toHaveLength(2);
    expect(text("current")).toBe("current of Tides under 2");
  });

  it("drops the old texts before the other titles are there", async () => {
    const { hub, reader, held, hold, all } = await setup();
    await reader.open("current");
    regrant(hub, A, G2, { title: "Harbours" });
    hold.add(`/${B}`);
    const going = reader.check();
    await settle();
    expect(held.map((h) => h.path)).toEqual([`/${B}`]);
    expect(reader.get()).toMatchObject({ names: { [A]: "Harbours" }, items: {} });
    for (const word of ["Tides", "Ovens", "Kites"]) expect(all()).not.toContain(word);
    held[0]!.go();
    await going;
    expect(reader.get().names).toEqual({ [A]: "Harbours", [B]: "Ovens", [C]: "Kites" });
  });

  it.each(["a text", "a refused text", "a missing text", "a text whose version got lost"])("is noticed with %s, which is not shown, and waits for the user", async (what) => {
    const { hub, reader, asked, text, html, all } = await setup();
    await reader.open("current");
    regrant(hub, A, G2, { title: "Harbours", ...(what === "a refused text" ? { version: "v2" } : {}) });
    if (what === "a missing text") hub.gone.add("note-1");
    hub.unpinned = what === "a text whose version got lost";
    await reader.open("note-1");
    expect(reader.get()).toMatchObject({ phase: "ready", chosen: A, view: null, blank: "regranted", items: {}, names: {}, newer: false });
    for (const word of ["Tides", "Harbours", "Ovens", "under 1", "under 2"]) expect(all()).not.toContain(word);
    expect(html()).toContain("Open it again");
    const before = asked.length;
    await settle();
    expect(asked).toHaveLength(before);
    hub.unpinned = false;
    await reader.refresh();
    await reader.open("current");
    expect(text("current")).toBe("current of Harbours under 2");
    expect(reader.get().names).toEqual({ [A]: "Harbours", [B]: "Ovens", [C]: "Kites" });
  });

  it("is noticed with an answer that there is no copy", async () => {
    const { hub, reader, all } = await setup();
    regrant(hub, A, G2);
    hub.gone.add(A);
    await reader.check();
    expect(reader.get()).toMatchObject({ view: null, blank: "none", items: {} });
    expect(reader.get().names).toEqual({ [B]: "Ovens", [C]: "Kites" });
    expect(all()).not.toContain("Tides");
  });
});

describe("the same grant", () => {
  it("keeps a newer copy an offer, and the old text until the user takes it", async () => {
    const { hub, reader, text } = await setup();
    await reader.open("current");
    regrant(hub, A, G1, { version: "v2" });
    await reader.check();
    expect(reader.get()).toMatchObject({ newer: true, view: { version: '"v1"' } });
    expect(text("current")).toBe("current of Tides under 1");
    await reader.open("note-1");
    expect(text("note-1")).toBe("waiting");
    await reader.refresh();
    expect(reader.get()).toMatchObject({ newer: false, items: {}, view: { version: '"v2"' } });
  });

  it("keeps the texts beside one that is refused or missing", async () => {
    const { hub, reader, text } = await setup();
    await reader.open("current");
    hub.gone.add("note-1");
    await reader.open("note-1");
    expect([text("current"), text("note-1")]).toEqual(["current of Tides under 1", "missing"]);
    regrant(hub, A, G1, { version: "v2" });
    await reader.open("record-1");
    expect([text("current"), text("record-1"), reader.get().newer]).toEqual(["current of Tides under 1", "waiting", true]);
  });
});

describe("a version that gets lost on the way", () => {
  it("fails one text under the same grant, which can be tried again, and keeps the others", async () => {
    const { hub, reader, asked, text, html } = await setup();
    await reader.open("current");
    hub.unpinned = true;
    await reader.open("record-1");
    expect(reader.get()).toMatchObject({ newer: false, away: false, blank: null, view: { version: '"v1"' } });
    expect([text("current"), text("record-1")]).toEqual(["current of Tides under 1", "failed"]);
    expect(html()).not.toContain("Open it again");
    const before = asked.length;
    await settle();
    expect(asked).toHaveLength(before);
    hub.unpinned = false;
    await reader.open("record-1");
    expect(text("record-1")).toBe("record-1 of Tides under 1");
  });

  it("is no proof without a grant", async () => {
    const { hub, reader, all } = await setup();
    await reader.open("current");
    hub.unpinned = true;
    hub.itemGrant = null;
    await reader.open("note-1");
    expect(reader.get()).toMatchObject({ view: null, blank: "regranted", items: {}, names: {} });
    expect(all()).not.toContain("Tides");
  });
});

describe("another project", () => {
  it("loses its old title when the page comes back, and the open one keeps its texts", async () => {
    const { hub, reader, text, all } = await setup();
    await reader.open("current");
    regrant(hub, B, G2, { title: "Kilns" });
    regrant(hub, C, G2);
    hub.gone.add(C);
    await reader.check();
    expect(reader.get().names).toEqual({ [A]: "Tides", [B]: "Kilns" });
    expect(all()).not.toMatch(/Ovens|Kites/);
    expect(text("current")).toBe("current of Tides under 1");
  });

  it("goes off the list with its title when access to it ended", async () => {
    const { hub, reader, all } = await setup();
    hub.refused.add(B);
    await reader.check();
    expect(reader.get()).toMatchObject({ phase: "ready", projects: [A, C], names: { [A]: "Tides", [C]: "Kites" } });
    expect(all()).not.toContain("Ovens");
  });

  it("takes all earlier data away when its new grant is noticed by choosing it", async () => {
    const { hub, reader, held, hold, all, text } = await setup();
    regrant(hub, B, G2, { title: "Kilns" });
    hold.add(`/${A}`);
    const going = reader.choose(B);
    await settle();
    expect(reader.get()).toMatchObject({ chosen: B, view: { overview: { title: "Kilns" } }, names: { [B]: "Kilns" } });
    expect(all()).not.toMatch(/Tides|Ovens|Kites/);
    held[0]!.go();
    await going;
    await reader.open("current");
    expect(text("current")).toBe("current of Kilns under 2");
    hold.clear();
    await reader.choose(A);
    expect(reader.get()).toMatchObject({ chosen: A, items: {}, view: { overview: { title: "Tides" } } });
  });

  it("keeps its own grant, which can differ from the others", async () => {
    const { reader, text } = await setup({ [B]: { grant: G2 }, [C]: { grant: G3 } });
    await reader.choose(B);
    await reader.open("current");
    await reader.check();
    expect(text("current")).toBe("current of Ovens under 2");
    expect(reader.get().names).toEqual({ [A]: "Tides", [B]: "Ovens", [C]: "Kites" });
  });
});

describe("a late answer", () => {
  it("with a text of the earlier grant does not come back", async () => {
    const { hub, reader, held, hold, text, all } = await setup();
    hold.add(`/${A}/items/current`);
    const late = reader.open("current");
    await settle();
    regrant(hub, A, G2, { title: "Harbours" });
    await reader.check();
    hold.clear();
    await reader.open("current");
    held[0]!.go();
    await late;
    expect(text("current")).toBe("current of Harbours under 2");
    expect(all()).not.toContain("Tides");
  });

  it("about the project that was open does not reach the one chosen since", async () => {
    const { hub, reader, held, hold } = await setup();
    hold.add(`/${A}`);
    const late = reader.check();
    await settle();
    regrant(hub, A, G2);
    await reader.choose(B);
    await reader.open("current");
    const before = reader.get();
    held[0]!.go();
    await late;
    expect(reader.get()).toEqual(before);
  });

  it("with an old title does not replace the one that came with the new grant", async () => {
    const { hub, reader, held, hold, all } = await setup();
    hold.add(`/${B}`);
    const late = reader.check();
    await settle();
    regrant(hub, B, G2, { title: "Kilns" });
    hold.clear();
    await reader.choose(B);
    await reader.choose(A);
    held[0]!.go();
    await late;
    expect(reader.get()).toMatchObject({ chosen: A, names: { [A]: "Tides", [B]: "Kilns", [C]: "Kites" } });
    expect(all()).not.toContain("Ovens");
  });
});

describe("the newest look at the Hub", () => {
  it("replaces the first overview, which was asked before the access changed", async () => {
    const { hub, reader, asked, held, hold, all } = await setup({}, false);
    hold.add(`/${A}`);
    const starting = reader.start();
    await settle();
    regrant(hub, A, G2, { title: "Harbours" });
    const checking = reader.check();
    await settle();
    expect(asked.filter((p) => p === `/${A}`)).toHaveLength(2);
    held[0]!.go();
    await starting;
    expect(reader.get()).toMatchObject({ phase: "ready", view: null, blank: "loading", names: {} });
    held[1]!.go();
    await checking;
    expect(reader.get()).toMatchObject({ busy: false, view: { overview: { title: "Harbours" } }, names: { [A]: "Harbours", [B]: "Ovens", [C]: "Kites" } });
    expect(all()).not.toContain("Tides");
    // Each title was asked for once.
    expect(asked.filter((p) => p === `/${B}` || p === `/${C}`)).toEqual([`/${B}`, `/${C}`]);
  });

  it.each([["in the order of the questions", [0, 1]], ["the other way round", [1, 0]]])("wins over an earlier one with a grant in between, %s", async (_order, order) => {
    const { hub, reader, held, hold, text, all } = await setup();
    await reader.open("current");
    const seen: string[] = [];
    reader.subscribe(() => seen.push(all()));
    hold.add(`/${A}`);
    regrant(hub, A, G2, { title: "Harbours", version: "v2" });
    const first = reader.check();
    await settle();
    regrant(hub, A, G3, { title: "Lagoons", version: "v3" });
    const second = reader.check();
    await settle();
    for (const i of order) {
      held[i]!.go();
      await settle();
    }
    await Promise.all([first, second]);
    expect(reader.get()).toMatchObject({ newer: false, view: { version: '"v3"', overview: { title: "Lagoons" } }, names: { [A]: "Lagoons", [B]: "Ovens", [C]: "Kites" } });
    expect(seen.join()).not.toContain("Harbours");
    await reader.open("current");
    expect(text("current")).toBe("current of Lagoons under 3");
  });

  it("still takes the newer copy that the user had asked for", async () => {
    const { hub, reader, held, hold } = await setup();
    regrant(hub, A, G1, { version: "v2" });
    await reader.check();
    hold.add(`/${A}`);
    const taking = reader.refresh();
    const checking = reader.check();
    await settle();
    for (const h of held) h.go();
    await Promise.all([taking, checking]);
    expect(reader.get()).toMatchObject({ newer: false, busy: false, view: { version: '"v2"' } });
  });

  it("goes on when a text shows a grant in between", async () => {
    const { hub, reader, held, hold, all } = await setup();
    await reader.open("current");
    hold.add(`/${A}/items/note-1`).add(`/${A}`);
    regrant(hub, A, G2, { title: "Harbours" });
    const late = reader.open("note-1");
    await settle();
    regrant(hub, A, G3, { title: "Lagoons" });
    const checking = reader.check();
    await settle();
    held[0]!.go();
    await late;
    expect(reader.get()).toMatchObject({ view: null, items: {} });
    expect(all()).not.toMatch(/Tides|Harbours/);
    held[1]!.go();
    await checking;
    expect(reader.get()).toMatchObject({ blank: null, items: {}, view: { overview: { title: "Lagoons" } } });
  });

  describe.each(["412", "428", "200"])("beside a text that is answered with %s under a new grant", (status) => {
    const change = (hub: Awaited<ReturnType<typeof setup>>["hub"], more: Partial<Project> = {}) => {
      hub.unpinned = status === "428";
      regrant(hub, A, G2, { title: "Harbours", ...(status === "412" ? { version: "v2" } : {}), ...more });
    };

    it("does not bring the old title back when it was asked first and comes last", async () => {
      const { hub, reader, held, hold, html, all } = await setup();
      hold.add(`/${A}`);
      const looking = reader.check();
      await settle();
      change(hub);
      await reader.open("record-1");
      expect(reader.get()).toMatchObject({ view: null, blank: "regranted" });
      held[0]!.go();
      await looking;
      expect(reader.get()).toMatchObject({ view: null, blank: "regranted", names: {}, items: {}, busy: false });
      expect(html()).toContain("Open it again");
      expect(all()).not.toContain("Tides");
      hold.clear();
      hub.unpinned = false;
      await reader.refresh();
      expect(reader.get()).toMatchObject({ view: { overview: { title: "Harbours" } }, names: { [A]: "Harbours", [B]: "Ovens", [C]: "Kites" } });
    });

    it("is dropped by the text when it was asked first and comes first", async () => {
      const { hub, reader, held, hold, all } = await setup();
      hold.add(`/${A}`).add(`/${A}/items/record-1`);
      const looking = reader.check();
      await settle();
      change(hub);
      const opening = reader.open("record-1");
      await settle();
      held[0]!.go();
      await looking;
      expect(reader.get().view?.overview.title).toBe("Tides");
      held[1]!.go();
      await opening;
      expect(reader.get()).toMatchObject({ view: null, blank: "regranted", names: {} });
      expect(all()).not.toContain("Tides");
    });

    it("counts when it was asked after the text", async () => {
      const { hub, reader, held, hold, all } = await setup();
      hold.add(`/${A}`).add(`/${A}/items/record-1`);
      change(hub);
      const opening = reader.open("record-1");
      await settle();
      const looking = reader.check();
      await settle();
      held[0]!.go();
      await opening;
      expect(reader.get()).toMatchObject({ view: null, blank: "regranted" });
      held[1]!.go();
      await looking;
      expect(reader.get()).toMatchObject({ blank: null, view: { overview: { title: "Harbours" } }, names: { [A]: "Harbours" } });
      expect(all()).not.toContain("Tides");
    });
  });

  it("does not bring back the grant that has ended, even if it was asked after the text", async () => {
    const { hub, reader, held, hold, all } = await setup();
    hold.add(`/${A}`).add(`/${A}/items/record-1`);
    // The Hub can answer two requests in another order than they were asked: here the text last.
    regrant(hub, A, G2);
    const opening = reader.open("record-1");
    regrant(hub, A, G1);
    const looking = reader.check();
    await settle();
    expect(held.map((h) => h.path)).toEqual([`/${A}/items/record-1`, `/${A}`]);
    held[0]!.go();
    await opening;
    held[1]!.go();
    await looking;
    expect(reader.get()).toMatchObject({ view: null, blank: "regranted", names: {}, busy: false });
    expect(all()).not.toContain("Tides");
    hold.clear();
    regrant(hub, A, G2, { title: "Harbours" });
    await reader.refresh();
    expect(reader.get()).toMatchObject({ blank: null, view: { overview: { title: "Harbours" } } });
  });

  it("ends a late one when access is lost", async () => {
    const { hub, reader, held, hold } = await setup();
    hold.add(`/${A}`);
    const late = reader.check();
    await settle();
    hold.clear();
    hub.refused.add(A);
    await reader.check();
    held[0]!.go();
    await late;
    expect(reader.get()).toMatchObject({ phase: "ended", why: "access", view: null, names: {} });
  });
});

describe("a grant that is missing or has another form", () => {
  it("is no proof for data that has a grant", async () => {
    const { hub, reader, text, all } = await setup();
    await reader.open("current");
    regrant(hub, A, null, { title: "Harbours" });
    await reader.check();
    expect(reader.get()).toMatchObject({ items: {}, view: { overview: { title: "Harbours" } } });
    await reader.open("current");
    regrant(hub, A, G1);
    await reader.check();
    expect([text("current"), all().includes("Tides")]).toEqual([undefined, false]);
  });

  it("does not start a loop when only the overview names it", async () => {
    const { hub, reader, asked } = await setup();
    hub.itemGrant = null;
    await reader.open("current");
    expect(reader.get()).toMatchObject({ view: null, blank: "regranted", items: {} });
    const before = asked.length;
    await settle();
    expect(asked).toHaveLength(before);
  });

  it.each(["", "abc", G2.toUpperCase().replace(/2/g, "A"), `${G1}, ${G1}`, `${G1}0`])("is refused as %j, and everything is dropped", async (grant) => {
    const { hub, reader, all } = await setup();
    await reader.open("current");
    regrant(hub, A, grant);
    await reader.check();
    expect(reader.get()).toMatchObject({ view: null, blank: "unreadable", items: {} });
    await reader.check();
    expect(reader.get()).toMatchObject({ view: null, blank: "unreadable" });
    expect(all()).not.toContain("Tides");
    regrant(hub, A, G1);
    await reader.refresh();
    expect(reader.get()).toMatchObject({ blank: null, view: { overview: { title: "Tides" } } });
  });

  it("works as before with a server that never names one", async () => {
    const none = { grant: null };
    const { hub, reader, text } = await setup({ [A]: none, [B]: none, [C]: none });
    await reader.open("current");
    regrant(hub, A, null, { version: "v2" });
    await reader.check();
    expect(reader.get()).toMatchObject({ newer: true, view: { version: '"v1"' } });
    expect(text("current")).toMatch(/^current of Tides/);
  });
});

it("never puts the grant into the state or on the page", async () => {
  const { hub, reader, all } = await setup();
  await reader.open("current");
  regrant(hub, A, G2);
  await reader.check();
  await reader.open("note-1");
  for (const grant of [G1, G2]) expect(all()).not.toContain(grant);
});
