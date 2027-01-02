import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { createHubControl } from "../server/hubControl.ts";
import { HubStore } from "../server/hubStore.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";
import { ResearchGrants, researchOwner } from "../server/researchAccess.ts";
import { openResearchCopies, type CopyBoundary, type CopyOutcome, type CopyReceiver, type CopyText, type CopyVersion, type Delivery } from "../server/researchCopies.ts";
import { researchEntry } from "../server/researchEntry.ts";
import { readItem, readOverview } from "../shared/phoneResearch.ts";
import { createReader } from "../web/src/phoneResearch/reader.ts";

// Every project, text, machine and host here is invented, and so is the boundary. It is not the reviewed one.
const user = "owner@example.org";
const host = "hub.example.ts.net";
const config = loadPhoneProjectionConfig(hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: host } }, user));
const tides = randomUUID();
const birds = randomUUID();
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

type Copy = Extract<Delivery, { kind: "copy" }>;
const digestOf = ({ title, texts }: Pick<Copy, "title" | "texts">) => sha(JSON.stringify([title, texts]));
const boundary: CopyBoundary = {
  read(raw) {
    const d = structuredClone(raw) as Delivery;
    if (!["copy", "off", "check"].includes(d.kind)) throw new Error("unfit");
    if (d.kind === "copy" && d.version.digest !== digestOf(d)) throw new Error("unfit digest");
    return d;
  },
  cleared: (text) => !text.includes("PRIVATE"),
};

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function folder() {
  const dir = mkdtempSync(path.join(tmpdir(), "atlas-copies-"));
  chmodSync(dir, 0o700);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const first = { current: "# Now\n\nFourteen pools.\n", "record-a": "---\nx: y\n---\n# Count the pools\n\nTwelve.\n", "record-b": "# Count **again**\n\n웅덩이는 14개.\n", "note-a": "Maybe wind?\nMore.", "note-b": "" };
function copyOf(content: Record<string, string>, base: CopyVersion | null = null, project = tides, more: Partial<Copy> = {}): Copy {
  const texts = Object.entries(content).map(([id, text]): CopyText => ({
    kind: id === "current" ? "current" : id.startsWith("note-") ? "note" : "record", id, bytes: Buffer.byteLength(text), sha256: sha(text),
    record: id.startsWith("record-") ? { date: id === "record-a" ? "2031-05-01" : "2031-05-02", significance: id === "record-a" ? null : "major", superseded: id === "record-a" } : null,
  }));
  const body = { title: project === tides ? "Tide pools" : "Birds", texts };
  return { kind: "copy", project, base, version: { seq: (base?.seq ?? 0) + 1, digest: digestOf({ ...body, ...more }) }, copiedAt: 900, omitted: 0, ...body, ...more };
}
const off = (base: CopyVersion | null, project = tides): Delivery => ({ kind: "off", project, base, version: { seq: (base?.seq ?? 0) + 1, digest: "off" } });
function send(to: CopyReceiver, content: Record<string, string>, base: CopyVersion | null = null, project = tides): CopyOutcome {
  for (const text of Object.values(content)) to.put(project, sha(text), text);
  return to.deliver(copyOf(content, base, project));
}
const headOf = (outcome: CopyOutcome) => {
  if (!("head" in outcome) || !outcome.head) throw new Error(`no head: ${outcome.outcome}`);
  return outcome.head;
};

function setup(dir = folder()) {
  const clock = { now: 1_000 };
  const file = path.join(dir, "research-copies.db");
  const open = () => {
    const copies = openResearchCopies(file, { now: () => clock.now });
    cleanup.push(() => { try { copies.close(); } catch { /* The test closed it. */ } });
    return { copies, source: copies.source, laptop: copies.receiver("laptop", () => "laptop", boundary)! };
  };
  return { dir, file, clock, open, ...open() };
}
type Source = ReturnType<typeof setup>["source"];
const shown = (source: Source, project = tides) => {
  const text = source.overview(project);
  return text && { ...text, page: readOverview(JSON.parse(text.json), project)! };
};
const textOf = (source: Source, id: string, version = source.overview(tides)!.version) => {
  const text = source.item(tides, version, id);
  return text && text !== "changed" ? readItem(JSON.parse(text.json), id)!.text : text;
};
/** All that the page can get, so that two moments can be compared. */
const everything = (source: Source, project = tides) => {
  const now = shown(source, project);
  return now && [now.epoch, now.version, now.page.title, now.page.copy, ...["current", ...now.page.copy.records.map((r) => r.id), ...now.page.copy.notes.map((n) => n.id)]
    .map((id) => source.item(project, now.version, id))];
};
/** Everything in the folder, also what SQLite left in free pages. */
const bytes = (dir: string) => Buffer.concat(readdirSync(dir).map((name) => readFileSync(path.join(dir, name))));

describe("a complete copy", () => {
  it("has the form that the page reads, with titles from the cleared texts", () => {
    const { source, laptop } = setup();
    expect(source.overview(tides)).toBeNull();
    expect(source.projectEpoch(tides)).toBeNull();
    expect(headOf(send(laptop, first))).toMatchObject({ live: true, checks: 1, source: "laptop", receivedAt: 1_000, confirmedAt: 1_000, held: [] });
    const now = shown(source)!;
    expect(now.page).toEqual({
      format: 1, project: tides, title: "Tide pools",
      copy: {
        copiedAt: 900, omitted: 0, current: true,
        records: [
          { id: "record-b", title: "Count **again**", date: "2031-05-02", significance: "major", superseded: false },
          { id: "record-a", title: "Count the pools", date: "2031-05-01", significance: null, superseded: true },
        ],
        notes: [{ id: "note-a", title: "Maybe wind?" }, { id: "note-b", title: "" }],
      },
      sync: { laptopSeenAt: 1_000, stale: null },
    });
    expect(JSON.parse(now.json)).toEqual(now.page);
    expect(now.epoch).toBe(source.projectEpoch(tides));
    for (const [id, text] of Object.entries(first)) expect(textOf(source, id)).toBe(text);
    expect(textOf(source, "record-none")).toBeNull();
    expect(source.item(tides, "other", "current")).toBe("changed");
  });

  it("changes at once, sends only new texts again, and keeps no replaced text in the file", () => {
    const { dir, source, laptop } = setup();
    const one = headOf(send(laptop, first));
    const before = shown(source)!;
    const second = { ...first, current: "# Now\n\nSixteen pools.\n", "note-c": first["note-a"] };
    delete (second as Record<string, string>)["record-a"];
    laptop.put(tides, sha(second.current), second.current);
    expect(source.overview(tides)!.version).toBe(before.version);
    expect(laptop.deliver(copyOf(second, one.version)).outcome).toBe("accepted");
    const after = shown(source)!;
    expect(after.version).not.toBe(before.version);
    expect(after.epoch).toBe(before.epoch);
    for (const [id, text] of Object.entries(second)) expect(textOf(source, id)).toBe(text);
    expect(textOf(source, "record-a")).toBeNull();
    expect(source.item(tides, before.version, "current")).toBe("changed");
    const left = bytes(dir);
    for (const gone of ["Fourteen", "Twelve"]) expect(left.includes(gone)).toBe(false);
    expect(left.includes("Sixteen")).toBe(true);
  });

  it("gets a new version also when an earlier content comes back", () => {
    const { source, laptop } = setup();
    const versions = [];
    let base = null;
    for (const content of [first, { current: "other" }, first]) {
      base = headOf(send(laptop, content, base)).version;
      versions.push(source.overview(tides)!.version);
    }
    expect(new Set(versions).size).toBe(3);
  });
});

describe("what does not replace the last copy", () => {
  it("a part of a copy, a wrong digest, or a text that is not cleared", () => {
    const { source, laptop, clock } = setup();
    const one = headOf(send(laptop, first));
    const before = everything(source);
    const next = { ...first, current: "new text", "note-d": "another" };
    laptop.put(tides, sha("new text"), "new text");
    clock.now = 2_000;
    expect(laptop.deliver(copyOf(next, one.version))).toEqual({ outcome: "incomplete", missing: [sha("another")] });
    expect(everything(source)).toEqual(before);
    expect(shown(source)!.page.sync).toEqual({ laptopSeenAt: 1_000, stale: { reason: "incomplete", since: 2_000 } });

    expect(() => laptop.put(tides, sha("x"), "y")).toThrow();
    expect(() => laptop.put(tides, sha("PRIVATE"), "PRIVATE")).toThrow();
    const good = copyOf(first, one.version);
    expect(() => laptop.deliver({ ...good, title: "Changed" })).toThrow("unfit digest");
    expect(() => laptop.deliver(copyOf(first, one.version, tides, { title: "PRIVATE" }))).toThrow();
    const size = copyOf(first, one.version).texts.map((t) => ({ ...t, bytes: t.bytes + 1 }));
    expect(() => laptop.deliver(copyOf(first, one.version, tides, { texts: size }))).toThrow();
    for (const texts of [[...good.texts, good.texts[0]!], [{ ...good.texts[0]!, id: "other" }], [{ ...good.texts[1]!, record: null }], [{ ...good.texts[3]!, id: "Note A" }]]) {
      expect(() => laptop.deliver(copyOf(first, one.version, tides, { texts }))).toThrow();
    }
    expect(everything(source)).toEqual(before);

    // The rest arrives later, and only the missing text is needed.
    laptop.put(tides, sha("another"), "another");
    expect(laptop.deliver(copyOf(next, one.version)).outcome).toBe("accepted");
    expect(shown(source)!.page.sync.stale).toBeNull();
  });

  it("another machine, before or after the operator chose one", () => {
    const { copies, source, laptop } = setup();
    let allowed: string | null = null;
    const other = copies.receiver("other", () => allowed, boundary)!;
    const nobody = copies.receiver("", () => "", boundary)!;
    for (const who of [other, nobody]) {
      expect(() => who.head(tides)).toThrow();
      expect(() => who.put(tides, sha("a"), "a")).toThrow();
      expect(who.deliver(copyOf({ current: "a" }))).toEqual({ outcome: "wrong-source" });
    }
    const one = headOf(send(laptop, first));
    const before = everything(source);
    // The operator chose another laptop. The project of the first one does not move to it by itself.
    allowed = "other";
    expect(() => other.put(tides, sha("a"), "a")).toThrow();
    expect(() => other.head(tides)).toThrow();
    for (const d of [copyOf(first, one.version), off(one.version), { kind: "check", project: tides, version: one.version, after: 1, held: [] }]) {
      expect(other.deliver(d)).toEqual({ outcome: "wrong-source" });
    }
    expect(everything(source)).toEqual(before);
    expect(send(other, { current: "mine" }, null, birds).outcome).toBe("accepted");
  });

  it("an old, repeated or skipped version", () => {
    const { source, laptop, clock } = setup();
    const one = headOf(send(laptop, first));
    const two = headOf(send(laptop, { current: "two" }, one.version));
    const before = everything(source);
    clock.now = 9_000;
    for (const late of [copyOf(first), copyOf({ current: "fork" }, one.version), copyOf({ current: "skip" }, { seq: 5, digest: "d" }), off(one.version), off(null)]) {
      expect(laptop.deliver(late)).toEqual({ outcome: "stale", head: two });
    }
    // A repeat says nothing about the laptop now.
    expect(laptop.deliver(copyOf({ current: "two" }, one.version))).toEqual({ outcome: "duplicate", head: two });
    expect(shown(source)!.page.sync.laptopSeenAt).toBe(1_000);
    expect(everything(source)).toEqual(before);
    expect(() => laptop.deliver({ ...copyOf({ current: "x" }, two.version), version: { seq: 7, digest: copyOf({ current: "x" }).version.digest } })).toThrow();
  });

  it("anything at all while there is no reviewed boundary", () => {
    const { copies, source } = setup();
    expect(copies.receiver("laptop", () => "laptop", null)).toBeNull();
    expect(Object.keys(copies).sort()).toEqual(["assistant", "close", "receiver", "source"]);
    expect(Object.keys(source).sort()).toEqual(["item", "overview", "projectEpoch"]);
  });
});

describe("what the page says about the laptop", () => {
  it("follows each check once and in order, and never changes the version", () => {
    const { source, laptop, clock } = setup();
    const { version } = headOf(send(laptop, first));
    const etag = source.overview(tides)!.version;
    const check = (after: number, held: { kind: string; reason: string; count: number }[] = []) => laptop.deliver({ kind: "check", project: tides, version, after, held });
    const sync = () => shown(source)!.page.sync;
    clock.now = 121_000;
    expect(sync()).toEqual({ laptopSeenAt: 1_000, stale: null });
    clock.now = 121_001;
    expect(sync()).toEqual({ laptopSeenAt: 1_000, stale: { reason: "away", since: 1_000 } });
    clock.now = 130_000;
    const hold = [{ kind: "notes", reason: "too-large", count: 1 }];
    expect(headOf(check(1, hold))).toMatchObject({ checks: 2, held: hold, confirmedAt: 1_000 });
    clock.now = 140_000;
    check(2, hold);
    expect(sync()).toEqual({ laptopSeenAt: 140_000, stale: { reason: "incomplete", since: 130_000 } });
    // The late answer of an earlier look does not clear the newer hold.
    expect(check(1).outcome).toBe("stale");
    expect(sync().stale?.reason).toBe("incomplete");
    expect(headOf(check(3))).toMatchObject({ checks: 4, held: [], confirmedAt: 140_000 });
    expect(sync()).toEqual({ laptopSeenAt: 140_000, stale: null });
    clock.now = 5;
    expect(sync().stale?.reason).toBe("away");
    expect(source.overview(tides)!.version).toBe(etag);
    expect(laptop.deliver({ kind: "check", project: birds, version, after: 1, held: [] })).toEqual({ outcome: "stale", head: null });
  });
});

describe("after the user turned a copy off", () => {
  it("nothing of it is left, no old copy returns, and a new one has another epoch", () => {
    const { dir, file, source, laptop, copies, open } = setup();
    const one = headOf(send(laptop, first));
    send(laptop, { current: "Birds stay" }, null, birds);
    const other = everything(source, birds);
    const was = source.overview(tides)!;
    laptop.put(tides, sha("Late draft"), "Late draft");
    const gone = headOf(laptop.deliver(off(one.version)));
    expect(gone).toMatchObject({ live: false, checks: 2 });
    expect([source.projectEpoch(tides), source.overview(tides), source.item(tides, was.version, "current")]).toEqual([null, null, null]);
    for (const text of ["Fourteen", "Twelve", "웅덩이", "Maybe wind", "Count", "Tide pools", "Late draft", was.version, was.epoch]) expect(bytes(dir).includes(text), text).toBe(false);
    expect(everything(source, birds)).toEqual(other);

    // A text or a copy from before the choice, also after a restart.
    laptop.put(tides, sha("Twelve again"), "Twelve again");
    expect(bytes(dir).includes("Twelve again")).toBe(false);
    copies.close();
    const again = open();
    expect(again.laptop.deliver(copyOf(first, one.version)).outcome).toBe("stale");
    expect(again.laptop.deliver(copyOf(first)).outcome).toBe("stale");
    expect(again.laptop.deliver(off(one.version)).outcome).toBe("duplicate");
    expect(again.source.projectEpoch(tides)).toBeNull();
    expect(send(again.laptop, first, gone.version).outcome).toBe("accepted");
    const back = again.source.overview(tides)!;
    expect(back.epoch).not.toBe(was.epoch);
    expect(back.version).not.toBe(was.version);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("works for a project that never had a copy", () => {
    const { source, laptop } = setup();
    const gone = headOf(laptop.deliver(off(null)));
    expect(gone.live).toBe(false);
    expect(source.projectEpoch(tides)).toBeNull();
    expect(laptop.deliver(copyOf(first)).outcome).toBe("stale");
  });
});

describe("restarts and other processes", () => {
  it("give the same version and the same texts, and drop what was waiting", () => {
    const { dir, copies, source, laptop, open } = setup();
    const one = headOf(send(laptop, first));
    const before = everything(source);
    laptop.put(tides, sha("Half a copy"), "Half a copy");
    expect(bytes(dir).includes("Half a copy")).toBe(false);
    copies.close();
    const again = open();
    expect(everything(again.source)).toEqual(before);
    expect(again.laptop.head(tides)).toEqual(one);
    expect(again.laptop.deliver(copyOf({ current: "Half a copy" }, one.version))).toMatchObject({ outcome: "incomplete" });
    expect(everything(again.source)).toEqual(before);
  });

  it("forget texts whose copy never came", () => {
    vi.useFakeTimers();
    const { laptop } = setup();
    laptop.put(tides, sha("a"), "a");
    vi.advanceTimersByTime(9 * 60_000);
    laptop.put(tides, sha("b"), "b");
    vi.advanceTimersByTime(9 * 60_000);
    expect(laptop.deliver(copyOf({ current: "a", "note-a": "b", "note-b": "c" }))).toEqual({ outcome: "incomplete", missing: [sha("c")] });
    vi.advanceTimersByTime(10 * 60_000);
    expect(laptop.deliver(copyOf({ current: "a", "note-a": "b" }))).toEqual({ outcome: "incomplete", missing: [sha("a"), sha("b")] });
  });

  it("leave the old copy whole when the process dies at any write of a new one, and the next try works", () => {
    const { dir, file, copies, source, laptop, open } = setup();
    const one = headOf(send(laptop, first));
    let before = everything(source);
    copies.close();
    const next = { ...first, current: "Newer", "record-b": "# Other\n", "note-z": "z".repeat(50_000) };
    const gone = off(one.version);
    const url = (name: string) => JSON.stringify(new URL(`../server/${name}`, import.meta.url).href);
    // A second process that is killed before its n-th write of this delivery, or just before the commit.
    const die = (n: number, delivery: Delivery, texts: string[]) => spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { createHash } from "node:crypto";
      import { DatabaseSync, StatementSync } from "node:sqlite";
      const { openResearchCopies } = await import(${url("researchCopies.ts")});
      const { file, n, delivery, texts } = JSON.parse(process.argv[1]);
      const laptop = openResearchCopies(file).receiver("laptop", () => "laptop", { read: (d) => d, cleared: () => true });
      for (const t of texts) laptop.put(delivery.project, createHash("sha256").update(t).digest("hex"), t);
      let writes = 0;
      const step = () => { if (writes++ === n) process.kill(process.pid, "SIGKILL"); };
      const { run } = StatementSync.prototype, { exec } = DatabaseSync.prototype;
      StatementSync.prototype.run = function (...a) { step(); return run.apply(this, a); };
      DatabaseSync.prototype.exec = function (sql) { if (sql === "COMMIT") step(); return exec.call(this, sql); };
      laptop.deliver(delivery);
      console.log("done after " + writes);`, JSON.stringify({ file, n, delivery, texts })], { encoding: "utf8" });
    for (const [delivery, texts] of [[copyOf(next, one.version), Object.values(next)], [gone, []]] as const) {
      let n = 0;
      for (; n < 30; n++) {
        const died = die(n, delivery, [...texts]);
        if (died.signal !== "SIGKILL") { expect(died.stdout, died.stderr).toMatch(/done after/); break; }
        const after = open();
        expect(everything(after.source)).toEqual(before);
        expect(after.laptop.head(tides)).toEqual(one);
        after.copies.close();
      }
      expect(n).toBeGreaterThan(delivery.kind === "copy" ? 5 : 2);
      // Put the first state back for the opt-out.
      if (delivery.kind === "copy") {
        const after = open();
        expect(textOf(after.source, "current")).toBe("Newer");
        after.copies.close();
        rmSync(file);
        const fresh = open();
        send(fresh.laptop, first);
        before = everything(fresh.source);
        Object.assign(one, fresh.laptop.head(tides));
        fresh.copies.close();
      }
    }
    const end = open();
    expect(end.source.projectEpoch(tides)).toBeNull();
    // A kill can leave a journal with old pages. The next change that succeeds removes it.
    expect(readdirSync(dir)).toEqual(["research-copies.db"]);
    expect(bytes(dir).includes("Fourteen")).toBe(false);
  }, 60_000);

  it("wait for no one while another process writes, and then read one whole copy", () => {
    const { file, source, laptop } = setup();
    const one = headOf(send(laptop, first));
    const before = everything(source);
    const other = new DatabaseSync(file);
    cleanup.push(() => other.close());
    other.exec("BEGIN IMMEDIATE");
    expect(everything(source)).toEqual(before);
    expect(() => send(laptop, { current: "busy" }, one.version)).toThrow(/locked/);
    other.exec("ROLLBACK");
    expect(laptop.deliver(copyOf({ current: "busy" }, one.version)).outcome).toBe("accepted");
  });
});

describe("the file", () => {
  it("is private, and is refused if it is another database, a link or open to others", () => {
    const { dir, file, copies } = setup();
    copies.close();
    expect(() => openResearchCopies("copies.db")).toThrow(/absolute/);
    const grants = path.join(dir, "grants.db");
    new ResearchGrants(grants).close();
    expect(() => openResearchCopies(grants)).toThrow(/does not hold/);
    expect(() => new ResearchGrants(file)).toThrow(/does not hold/);
    symlinkSync(file, path.join(dir, "link.db"));
    expect(() => openResearchCopies(path.join(dir, "link.db"))).toThrow(/private/);
    chmodSync(file, 0o644);
    expect(() => openResearchCopies(file)).toThrow(/private/);
    chmodSync(file, 0o600);
    openResearchCopies(file).close();
  });

  it("does not show a damaged copy, keeps the others, and takes the next copy", () => {
    const { file, source, laptop } = setup();
    const one = headOf(send(laptop, first));
    send(laptop, { current: "Birds" }, null, birds);
    const db = new DatabaseSync(file);
    cleanup.push(() => db.close());
    db.prepare("UPDATE texts SET text='altered' WHERE project=? AND id='current'").run(tides);
    expect(() => textOf(source, "current")).toThrow(/damaged/);
    expect(textOf(source, "record-a")).toBe(first["record-a"]);
    db.prepare("DELETE FROM texts WHERE project=? AND id='note-a'").run(tides);
    expect(() => source.overview(tides)).toThrow(/damaged/);
    expect(everything(source, birds)).not.toBeNull();
    const missing = laptop.deliver(copyOf({ ...first, "note-x": "x" }, one.version));
    expect(missing).toEqual({ outcome: "incomplete", missing: [sha(first.current), sha(first["note-a"]), sha("x")] });
    for (const text of [first.current, first["note-a"], "x"]) laptop.put(tides, sha(text), text);
    expect(laptop.deliver(copyOf({ ...first, "note-x": "x" }, one.version)).outcome).toBe("accepted");
    for (const [id, text] of Object.entries(first)) expect(textOf(source, id)).toBe(text);
    db.prepare("UPDATE copies SET body=replace(body,'Tide','Tidy') WHERE project=?").run(tides);
    expect(() => source.overview(tides)).toThrow(/damaged/);
  });
});

describe("through the private listener", () => {
  async function listener() {
    const t = setup();
    const registry = new Registry(path.join(t.dir, "registry.db"), { cacheFile: ":memory:" });
    cleanup.push(() => registry.close());
    const tables = () => registry.getDatabase().prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY name").all();
    const schema = tables();
    const hub = new HubStore(":memory:");
    cleanup.push(() => hub.close());
    const grants = new ResearchGrants(path.join(t.dir, "research-grants.db"));
    cleanup.push(() => grants.close());
    const phone = registry.phoneCredentials.issue({ label: "phone" });
    const sources = { grants, registry: registry.getDatabase(), projectEpoch: t.source.projectEpoch };
    const entry = researchEntry({ config, registry: registry.getDatabase(), grants, source: t.source, page: { html: "<!doctype html>", files: new Map() } });
    const server = createHubControl(config, registry.phoneCredentials, hub, entry);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(() => { server.closeAllConnections(); server.close(); });
    const { port } = server.address() as { port: number };
    const answers: { path: string; status: number; text: string }[] = [];
    /** What the browser does for the page, with the cookie and behind the proxy. */
    const ask = ((url: string, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
      const headers = { ...(init.headers as Record<string, string>), host: `${host}:8443`, "tailscale-user-login": user, cookie: `am_phone_token=${phone.token}`, "sec-fetch-site": "same-origin" };
      http.get({ host: "127.0.0.1", port, path: url, headers }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (part) => { text += part; }).on("end", () => {
          answers.push({ path: url, status: res.statusCode!, text });
          resolve(new Response(text, { status: res.statusCode, headers: res.headers.etag ? { etag: res.headers.etag } : {} }));
        });
      }).on("error", reject);
    })) as typeof fetch;
    return { ...t, registry, grants, phone, owner: researchOwner(sources), ask, answers, reader: () => createReader(ask), schema, tables };
  }

  it("the reader of the page gets one project, offers a newer copy, and loses all of it with the opt-out", async () => {
    const { laptop, owner, phone, reader, answers, source, schema, tables } = await listener();
    const one = headOf(send(laptop, first));
    send(laptop, { current: "Secret birds" }, null, birds);
    owner.grant(phone.credential.id, tides, "read");

    const page = reader();
    await page.start();
    expect(page.get()).toMatchObject({ phase: "ready", projects: [tides], names: { [tides]: "Tide pools" } });
    expect(page.get().view!.version).toBe(`"${source.overview(tides)!.version}"`);
    await page.open("record-b");
    expect(page.get().items["record-b"]).toEqual({ state: "ready", text: first["record-b"] });

    const two = headOf(send(laptop, { ...first, "note-a": "Changed" }, one.version));
    await page.open("note-a");
    expect(page.get()).toMatchObject({ newer: true, items: { "note-a": { state: "waiting" }, "record-b": { state: "ready" } } });
    await page.refresh();
    await page.open("note-a");
    expect(page.get()).toMatchObject({ newer: false, items: { "note-a": { state: "ready", text: "Changed" } } });

    const gone = headOf(laptop.deliver(off(two.version)));
    await page.check();
    expect(page.get()).toMatchObject({ phase: "ended", view: null, items: {} });
    // The same project comes back. The old grant does not open it, whether or not a request came in between.
    send(laptop, first, gone.version);
    const later = reader();
    await later.start();
    expect(later.get()).toMatchObject({ projects: [], view: null });
    expect(answers.map((a) => a.text).join()).not.toContain("birds");
    expect(answers.every((a) => !a.path.includes(birds))).toBe(true);
    expect(tables()).toEqual(schema);
    owner.grant(phone.credential.id, tides, "read");
    const new_ = reader();
    await new_.start();
    expect(new_.get().view).not.toBeNull();
  });

  it("does not open a project that was turned off and on again between two requests", async () => {
    const { laptop, owner, phone, ask, grants } = await listener();
    const one = headOf(send(laptop, first));
    owner.grant(phone.credential.id, tides, "assistant");
    const url = `/phone/research/api/projects/${tides}`;
    expect((await ask(url)).status).toBe(200);
    const gone = headOf(laptop.deliver(off(one.version)));
    send(laptop, first, gone.version);
    expect(grants.list()).toHaveLength(1);
    expect((await ask(url)).status).toBe(403);
    expect(grants.list()).toHaveLength(0);
  });

  it("says 503 for a damaged copy and names nothing", async () => {
    const { laptop, owner, phone, ask, file, answers } = await listener();
    send(laptop, first);
    send(laptop, { current: "Birds" }, null, birds);
    owner.grant(phone.credential.id, tides, "read");
    owner.grant(phone.credential.id, birds, "read");
    const db = new DatabaseSync(file);
    cleanup.push(() => db.close());
    db.prepare("DELETE FROM texts WHERE project=? AND id='note-a'").run(tides);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await ask(`/phone/research/api/projects/${tides}`)).status).toBe(503);
    expect(answers.at(-1)!.text).toBe('{"error":"Not available now. Try again."}');
    expect((await ask(`/phone/research/api/projects/${birds}`)).status).toBe(200);
  });
});

it("is used by nothing that the Hub starts", () => {
  const dir = path.join(import.meta.dirname, "..");
  const users = ["server", "scripts", "shared", "web/src"].flatMap((folder) => readdirSync(path.join(dir, folder), { recursive: true, encoding: "utf8" }).map((name) => path.join(folder, name)))
    .filter((name) => /\.(ts|tsx|mjs)$/.test(name) && existsSync(path.join(dir, name)) && readFileSync(path.join(dir, name), "utf8").includes("researchCopies"));
  expect(users).toEqual([]);
});
