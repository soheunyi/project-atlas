import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startLaptopResearchSync } from "../server/laptopResearchSync.ts";
import { provisionResearchQueue } from "../server/researchQueue.ts";
import { openResearchSync, type CheckedChange, type DeliverResearch, type ResearchInventory } from "../server/researchSync.ts";
import { Registry } from "../server/registry.ts";

let home: string, directory: string, storePin: string, a: string, b: string, first: string, second: string;
let registry: Registry;
const open = () => new Registry(join(home, "registry.db"), { cacheFile: ":memory:" });
const deliver = vi.fn<DeliverResearch>();
const sent = (id: string) => deliver.mock.calls.filter(([w]) => w.projectId === id).map(([w]) => w);
const kinds = (id: string) => sent(id).map(w => w.kind);
const wait = <T>(fn: () => T) => expect.poll(fn, { timeout: 2_000, interval: 15 });
const start = async () => (await startLaptopResearchSync({ enabled: true, home, directory, storePin, registry, deliver }))!;

function queueSQL(sql: string) {
  const db = new DatabaseSync(join(directory, "research-sync.db"));
  try { db.exec(sql); } finally { db.close(); }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "refresh-")));
  directory = join(home, "queue");
  fs.mkdirSync(directory, { mode: 0o700 });
  storePin = provisionResearchQueue({ home, directory });
  first = join(home, "first");
  second = join(home, "second");
  fs.mkdirSync(first);
  registry = open();
  a = registry.createWorkstream("A").id;
  b = registry.createWorkstream("B").id;
  registry.atlas.choose(a, first, 1);
  registry.atlas.choose(b, second, 2);
  deliver.mockReset().mockImplementation(async work => work.ticket);
});

afterEach(() => {
  registry.close();
  fs.rmSync(home, { recursive: true, force: true });
});

it("withdraws a checked change while waiting for an asynchronous inventory but still drains opt-outs", async () => {
  const inventory: ResearchInventory = { state: "complete", sourceGeneration: 1,
    projects: [{ projectId: a, root: first }, { projectId: b, root: second }] };
  const next = deferred<ResearchInventory>();
  const reply = deferred<number>();
  const offered = deferred<{ checked: CheckedChange; signal: AbortSignal; ticket: number }>();
  let bindings: ResearchInventory | Promise<ResearchInventory> = inventory;
  const sync = openResearchSync({ home, directory, storePin, bindings: () => bindings });
  try {
    await sync.refresh();
    await wait(() => sync.pending().length).toBe(2);
    const pass = sync.drain((work, signal, checked) => {
      if (work.projectId !== a) return Promise.resolve(null);
      offered.resolve({ checked: checked!, signal, ticket: work.ticket });
      return reply.promise;
    });
    const old = await offered.promise;
    bindings = next.promise;
    const refreshing = sync.refresh();
    expect(await old.checked.revalidate()).toBe(false);
    expect(old.signal.aborted).toBe(true);
    reply.resolve(old.ticket);
    expect(await pass).toBe(0);
    sync.setEnabled(b, false);
    expect(await sync.drain(deliver)).toBe(1);
    expect(kinds(b)).toEqual(["revoke"]);
    expect(kinds(a)).toEqual([]);
    expect(sync.pending().map(w => w.ticket)).toEqual([old.ticket]);
    next.resolve(inventory);
    expect(await refreshing).toBe(true);
    expect(await sync.drain(deliver)).toBe(1);
    expect(sent(a)[0]?.ticket).toBe(old.ticket);
    expect(await old.checked.revalidate()).toBe(false);
  } finally {
    sync.close();
  }
});

it.each(["orphan", "malformed", "invalid timestamp", "missing note table"])(
  "remembers available and missing directories through a partial startup and restart (%s)", async problem => {
    const db = registry.getDatabase();
    if (problem === "missing note table") db.exec("ALTER TABLE atlas_note_links RENAME TO saved");
    else if (problem === "invalid timestamp") {
      db.prepare("INSERT INTO atlas_projects VALUES(?,?,9223372036854775807)").run(registry.createWorkstream("Bad").id, first);
    } else if (problem === "malformed") registry.atlas.choose(registry.createWorkstream("Bad").id, "relative", 3);
    else db.prepare("INSERT INTO atlas_projects VALUES('orphan',?,3)").run(first);
    expect((await start()).status).toBe("paused");
    registry.close();
    fs.renameSync(first, first + ".selected");
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    registry = open();
    const host = await start();
    expect(host.status).toBe("paused");
    expect(deliver).not.toHaveBeenCalled();
    if (problem === "missing note table") registry.getDatabase().exec("ALTER TABLE saved RENAME TO atlas_note_links");
    else registry.getDatabase().exec("DELETE FROM atlas_projects WHERE chosen_at>=3");
    expect(await host.refresh()).toBe(true);
    await wait(() => deliver.mock.calls.length).toBe(2);
    expect(kinds(a)).toEqual(["incomplete"]);
    expect(kinds(b)).toEqual(["incomplete"]);
    fs.renameSync(first, first + ".replacement");
    fs.renameSync(first + ".selected", first);
    await host.reconnect();
    await wait(() => kinds(a)).toEqual(["incomplete", "change"]);
    expect(sent(a)[1]!.generation).toBe(sent(a)[0]!.generation);
    await wait(() => kinds(b)).toEqual(["incomplete", "incomplete"]);
    registry.atlas.choose(b, second, 4);
    await wait(() => kinds(b)).toEqual(["incomplete", "incomplete", "revoke", "change"]);
  });

it.each(["forget", "delete"])("isolates a failed retirement from an unrelated committed %s", async action => {
  queueSQL(`CREATE TRIGGER fail_first BEFORE INSERT ON pending
    WHEN NEW.kind='revoke' AND NEW.projectId='${a}'
    BEGIN SELECT RAISE(ABORT,'simulated write failure'); END`);
  fs.mkdirSync(second);
  const host = await start();
  await wait(() => deliver.mock.calls.length).toBe(2);
  await wait(host.pending).toEqual([]);
  const original = sent(b)[0]!.generation;
  deliver.mockClear();
  registry.atlas.forget(a);
  if (action === "forget") registry.atlas.forget(b);
  else registry.deleteWorkstream(b);
  expect(host.pending().map(w => [w.projectId, w.kind, w.generation])).toEqual([[b, "revoke", original]]);
  await wait(() => kinds(b)).toEqual(["revoke"]);
  expect(host.status).toBe("paused");
  expect(kinds(a)).toEqual([]);
  await wait(host.pending).toEqual([]);
  host.close();
  queueSQL("DROP TRIGGER fail_first");
  await start();
  await wait(() => kinds(a)).toEqual(["revoke"]);
  expect(kinds(b)).toEqual(["revoke"]);
});

it.each(["complete", "partial"])("keeps the first pin after a failed %s startup write and restart", async mode => {
  registry.atlas.forget(b);
  const initial = await start();
  await wait(() => kinds(a)).toEqual(["change"]);
  await wait(initial.pending).toEqual([]);
  initial.close();
  registry.atlas.forget(a);
  fs.mkdirSync(second);
  registry.atlas.choose(b, second, 2);
  if (mode === "partial") {
    registry.getDatabase().prepare("INSERT INTO atlas_projects VALUES('orphan',?,3)").run(first);
    queueSQL(`CREATE TRIGGER fail_write BEFORE INSERT ON bindings WHEN NEW.projectId='${b}'
      BEGIN SELECT RAISE(ABORT,'failed first pin'); END`);
  } else {
    queueSQL(`CREATE TRIGGER fail_write BEFORE INSERT ON pending WHEN NEW.kind='revoke' AND NEW.projectId='${a}'
      BEGIN SELECT RAISE(ABORT,'failed revoke'); END`);
  }
  const host = await start();
  expect(host.status).toBe("paused");
  fs.renameSync(second, second + ".original");
  fs.mkdirSync(second);
  expect(await host.refresh()).toBe(false);
  expect(kinds(b)).toEqual([]);
  registry.close();
  queueSQL("DROP TRIGGER fail_write");
  registry = open();
  registry.getDatabase().exec("DELETE FROM atlas_projects WHERE workstream_id='orphan'");
  expect((await start()).status).toBe("ready");
  await wait(() => kinds(b).length).toBe(1);
  expect(kinds(b)).toEqual(["incomplete"]);
  expect(kinds(a)).toEqual(["change", "revoke"]);
  registry.atlas.choose(b, second, 4);
  await wait(() => kinds(b)).toEqual(["incomplete", "revoke", "change"]);
});

it("disconnects with missing note links and never resurrects the selection on repair", async () => {
  registry.atlas.setLink(a, first, "note", a, true);
  const host = await start();
  await wait(() => deliver.mock.calls.length).toBe(2);
  await wait(host.pending).toEqual([]);
  const db = registry.getDatabase();
  db.exec("ALTER TABLE atlas_note_links RENAME TO saved");
  registry.atlas.forget(a);
  expect(db.prepare("SELECT 1 FROM atlas_projects WHERE workstream_id=?").get(a)).toBeUndefined();
  await wait(() => kinds(a)).toEqual(["change", "revoke"]);
  expect(sent(a)[1]!.generation).toBe(sent(a)[0]!.generation);
  expect(host.status).toBe("paused");
  db.exec("ALTER TABLE saved RENAME TO atlas_note_links");
  expect(await host.refresh()).toBe(true);
  expect(registry.atlas.project(a)).toBeNull();
  registry.atlas.choose(a, first, 2);
  await wait(() => kinds(a)).toEqual(["change", "revoke", "change"]);
  expect(registry.atlas.links(a, first, new Set(["note"]))).toEqual([{ noteId: "note", place: a }]);
});

it.each(["retry", "restart"])("preserves a failed revoke across identical reselection and %s", async mode => {
  queueSQL(`CREATE TRIGGER fail_revoke BEFORE INSERT ON pending
    WHEN NEW.projectId='${a}' AND NEW.kind='revoke' AND (SELECT enabled FROM bindings WHERE projectId='${b}')=1
    BEGIN SELECT RAISE(ABORT,'failed revoke'); END`);
  const host = await start();
  await wait(() => deliver.mock.calls.length).toBe(2);
  await wait(host.pending).toEqual([]);
  const original = sent(a)[0]!.generation;
  deliver.mockClear();
  registry.atlas.forget(a);
  registry.atlas.choose(a, first, 1);
  if (mode === "restart") {
    registry.close();
    queueSQL("DROP TRIGGER fail_revoke");
    registry = open();
    await start();
  } else {
    host.setEnabled(b, false); // Release the synthetic fault without closing the queue.
    expect(await host.refresh()).toBe(true);
  }
  await wait(() => kinds(a).length).toBeGreaterThan(0);
  expect(sent(a)[0]).toMatchObject({ kind: "revoke", generation: original });
  await wait(() => kinds(a)).toEqual(["revoke", "change"]);
  expect(sent(a)[1]!.generation).not.toBe(original);
});

it("reports a failed disconnect when the selection table is unavailable or a delete is ignored", () => {
  const db = registry.getDatabase();
  const observed = vi.fn();
  registry.atlas.observeBindings(observed);
  db.exec("ALTER TABLE atlas_projects RENAME TO saved");
  expect(() => registry.atlas.forget(a)).toThrow();
  db.exec("ALTER TABLE saved RENAME TO atlas_projects; ALTER TABLE atlas_note_links RENAME TO saved");
  expect(registry.atlas.project(a)).toBe(first);
  db.exec("CREATE TRIGGER ignore_delete BEFORE DELETE ON atlas_projects BEGIN SELECT RAISE(IGNORE); END");
  expect(() => registry.atlas.forget(a)).toThrow();
  expect(registry.atlas.project(a)).toBe(first);
  expect(observed).not.toHaveBeenCalled();
});

it("retries a committed forget after restart even with an unavailable selection table", async () => {
  queueSQL(`CREATE TRIGGER fail_revoke BEFORE INSERT ON pending WHEN NEW.kind='revoke'
    BEGIN SELECT RAISE(ABORT,'failed revoke'); END`);
  const host = await start();
  await wait(() => deliver.mock.calls.length).toBe(2);
  await wait(host.pending).toEqual([]);
  registry.atlas.forget(a);
  registry.close();
  queueSQL("DROP TRIGGER fail_revoke");
  registry = open();
  registry.getDatabase().exec("ALTER TABLE atlas_projects RENAME TO saved");
  const resumed = await start();
  expect(resumed.status).toBe("paused");
  await wait(() => kinds(a)).toEqual(["change", "revoke"]);
  expect(sent(a)[1]!.generation).toBe(sent(a)[0]!.generation);
  expect(kinds(b)).toEqual(["incomplete"]);
  registry.getDatabase().exec("ALTER TABLE saved RENAME TO atlas_projects");
  expect(await resumed.refresh()).toBe(true);
  await wait(() => kinds(b)).toEqual(["incomplete", "incomplete"]);
  expect(kinds(a)).toEqual(["change", "revoke"]);
});

it("keeps a missing first pin in memory if even staging fails, then persists it on retry", async () => {
  registry.atlas.forget(b);
  const initial = await start();
  await wait(() => kinds(a)).toEqual(["change"]);
  await wait(initial.pending).toEqual([]);
  initial.close();
  registry.atlas.choose(b, second, 2);
  queueSQL(`CREATE TRIGGER fail_stage BEFORE INSERT ON staged
    WHEN NEW.projectId='${b}' AND (SELECT enabled FROM bindings WHERE projectId='${a}')=1
    BEGIN SELECT RAISE(ABORT,'failed staging'); END`);
  const host = await start();
  expect(host.status).toBe("paused");
  fs.mkdirSync(second);
  host.setEnabled(a, false);
  expect(await host.refresh()).toBe(true);
  await wait(() => kinds(b)).toEqual(["incomplete"]);
  host.close();
  await start();
  await wait(() => kinds(b)).toEqual(["incomplete", "incomplete"]);
});

it("opens a version 2 private queue without resetting the pin, preference or pending ticket", async () => {
  registry.atlas.forget(b);
  const host = await start();
  await wait(() => kinds(a)).toEqual(["change"]);
  await wait(host.pending).toEqual([]);
  deliver.mockResolvedValue(null);
  host.setEnabled(a, false);
  await wait(() => kinds(a)).toEqual(["change", "revoke"]);
  const before = host.pending();
  host.close();
  queueSQL("DROP TABLE staged; PRAGMA user_version=2");
  deliver.mockClear();
  const resumed = await start();
  await wait(() => sent(a)).toEqual(before);
  expect(resumed.pending()).toEqual(before);
  deliver.mockImplementation(async work => work.ticket);
  await resumed.reconnect();
  await wait(resumed.pending).toEqual([]);
  expect(kinds(a)).toEqual(["revoke", "revoke"]);
});

it("rejects a replay of the old inventory after a staged removal commits during partial recovery", async () => {
  const selected: ResearchInventory = { state: "complete", sourceGeneration: 1, projects: [{ projectId: a, root: first }] };
  const empty: ResearchInventory = { state: "complete", sourceGeneration: 2, projects: [] };
  let inventory: ResearchInventory = selected;
  const openSync = () => openResearchSync({ home, directory, storePin, bindings: () => inventory });
  queueSQL(`CREATE TRIGGER fail_revoke BEFORE INSERT ON pending WHEN NEW.kind='revoke'
    BEGIN SELECT RAISE(ABORT,'failed revoke'); END`);
  let sync = openSync();
  try {
    expect(await sync.refresh()).toBe(true);
    inventory = empty;
    await expect(sync.refresh()).rejects.toThrow("failed revoke");
  } finally {
    sync.close();
  }
  queueSQL("DROP TRIGGER fail_revoke");
  sync = openSync();
  try {
    inventory = { state: "partial" };
    expect(await sync.refresh()).toBe(false);
    expect(await sync.drain(deliver)).toBe(1);
    expect(kinds(a)).toEqual(["revoke"]);
    inventory = selected;
    expect(await sync.refresh()).toBe(false);
    inventory = empty;
    expect(await sync.refresh()).toBe(true);
    expect(sync.pending()).toEqual([]);
  } finally {
    sync.close();
  }
});
