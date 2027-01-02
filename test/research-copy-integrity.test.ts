import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { openResearchCopies, type CopyBoundary, type CopyText, type CopyVersion, type Delivery } from "../server/researchCopies.ts";
import { readOverview } from "../shared/phoneResearch.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.useRealTimers();
});

const project = randomUUID();
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const boundary: CopyBoundary = { read: (raw) => structuredClone(raw) as Delivery, cleared: () => true };

function copy(current: string, base: CopyVersion | null = null, note?: string): Extract<Delivery, { kind: "copy" }> {
  const texts: CopyText[] = [{ id: "current", kind: "current", bytes: Buffer.byteLength(current), sha256: sha(current), record: null }];
  if (note) texts.push({ id: "note-a", kind: "note", bytes: Buffer.byteLength(note), sha256: sha(note), record: null });
  const version = { seq: (base?.seq ?? 0) + 1, digest: sha(JSON.stringify(texts)) };
  return { project, kind: "copy", title: "Tides", copiedAt: 100, omitted: 0, base, version, texts };
}

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "atlas-copy-integrity-"));
  chmodSync(dir, 0o700);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "copies.db");
  const clock = { now: 1_000 };
  const copies = openResearchCopies(file, { now: () => clock.now, waitingMs: 1_000 });
  cleanup.push(() => copies.close());
  const owner = { machine: "first" };
  const receiver = (name: string, policy = boundary) => copies.receiver(name, () => owner.machine, policy)!;
  const laptop = receiver("first");
  const stage = (text: string) => laptop.put(project, sha(text), text);
  return { copies, source: copies.source, receiver, laptop, stage, owner, file, clock };
}

it("the second machine must supply its own text before either machine has committed a copy", () => {
  const { receiver, stage, owner, source } = setup();
  stage("draft");
  owner.machine = "second";
  const strict = receiver("second", { ...boundary, cleared: (text) => text !== "draft" });
  expect(() => strict.put(project, sha("draft"), "draft")).toThrow();
  const missing = { outcome: "incomplete", missing: [sha("draft")] };
  expect(strict.deliver(copy("draft"))).toEqual(missing);
  const second = receiver("second");
  expect(second.deliver(copy("draft"))).toEqual(missing);
  expect(source.overview(project)).toBeNull();
  second.put(project, sha("draft"), "draft");
  expect(second.deliver(copy("draft"))).toMatchObject({ outcome: "accepted", head: { source: "second" } });
});

it("another sender cannot refresh the first sender's waiting period", () => {
  vi.useFakeTimers();
  const { receiver, stage, owner, laptop } = setup();
  stage("draft");
  vi.advanceTimersByTime(600);
  owner.machine = "second";
  const second = receiver("second");
  second.put(project, sha("second draft"), "second draft");
  vi.advanceTimersByTime(600);
  owner.machine = "first";
  expect(laptop.deliver(copy("draft"))).toEqual({ outcome: "incomplete", missing: [sha("draft")] });
  owner.machine = "second";
  expect(second.deliver(copy("second draft")).outcome).toBe("accepted");
});

it.each(["staged", "stored"])("rechecks a %s text against the clearance in effect at publication", (where) => {
  const { receiver, stage, laptop, source } = setup();
  const original = copy(where === "stored" ? "draft" : "initial");
  stage(where === "stored" ? "draft" : "initial");
  expect(laptop.deliver(original).outcome).toBe("accepted");
  if (where === "staged") stage("draft");
  const before = source.overview(project);
  const strict = receiver("first", { ...boundary, cleared: (text) => text !== "draft" });
  expect(() => strict.deliver(copy("draft", original.version))).toThrow(/text/);
  expect(source.overview(project)).toEqual(before);
  expect(laptop.head(project)!.version).toEqual(original.version);
});

it.each(["substituted", "removed"])("refuses a %s item under a previously valid phone version", (change) => {
  const { stage, file, laptop, source } = setup();
  stage("overview");
  stage("tentative");
  expect(laptop.deliver(copy("overview", null, "tentative")).outcome).toBe("accepted");
  const version = source.overview(project)!.version;
  expect(source.item(project, version, "unknown")).toBeNull();
  const db = new DatabaseSync(file);
  try {
    if (change === "removed") db.prepare("DELETE FROM texts WHERE project=? AND id='current'").run(project);
    else db.prepare("UPDATE texts SET text=?,sha256=? WHERE project=? AND id='current'").run("tentative", sha("tentative"), project);
  } finally { db.close(); }
  expect(source.item(project, "earlier", "current")).toBe("changed");
  expect(() => source.item(project, version, "current")).toThrow(/damaged/);
  expect(() => source.overview(project)).toThrow(/damaged/);
});

it("a delayed confirmation cannot hide either of two incomplete deliveries from either reader", () => {
  const { stage, laptop, source, copies, clock } = setup();
  stage("complete");
  const original = copy("complete");
  expect(laptop.deliver(original).outcome).toBe("accepted");
  const { version, epoch } = source.overview(project)!;
  const session = {
    project, epoch, context: original.version,
    permit: { project, grant: randomUUID(), phone: randomUUID(), scope: "assistant" as const },
  };
  // Admission is synthetic here. The real grant and revocation paths are covered by assistant-input.test.ts.
  const read = copies.assistant({
    enter() { throw new Error("unexpected entry"); },
    projects() { throw new Error("unexpected listing"); },
    resume(_permit, act) { return { ok: true, value: act() }; },
  });
  const phone = () => readOverview(JSON.parse(source.overview(project)!.json), project)!.sync;
  const check = (after: number) => laptop.deliver({ kind: "check", project, version: original.version, after, held: [] });
  for (const time of [2_000, 3_000]) {
    const before = laptop.head(project)!;
    clock.now = time;
    expect(laptop.deliver(copy("missing", original.version)).outcome).toBe("incomplete");
    expect(check(before.checks).outcome).toBe("stale");
    expect(phone()).toEqual({ laptopSeenAt: 1_000, stale: { reason: "incomplete", since: 2_000 } });
    expect(read(session, ["Question"])).toMatchObject({ ok: true, behind: true });
    expect(source.overview(project)!.version).toBe(version);
  }
  expect(check(laptop.head(project)!.checks).outcome).toBe("accepted");
  expect(phone()).toEqual({ laptopSeenAt: 3_000, stale: null });
  expect(read(session, ["Question"])).toMatchObject({ ok: true, behind: false });
});

it.each(["copy", "off"])("a duplicate %s preserves the next delivery's staged text", (kind) => {
  const { stage, laptop } = setup();
  const first: Delivery = kind === "copy" ? copy("first") : { kind: "off", project, base: null, version: { seq: 1, digest: "off" } };
  if (first.kind === "copy") stage("first");
  expect(laptop.deliver(first).outcome).toBe("accepted");
  const head = laptop.head(project);
  stage("next");
  expect(laptop.deliver(first)).toEqual({ outcome: "duplicate", head });
  expect(laptop.deliver(copy("next", first.version)).outcome).toBe("accepted");
});
