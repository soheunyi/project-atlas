// The phone page with the real entry of the Hub: a grant that is taken away and given again while the phone is offline.
// The listener is the real one on a free local port. Everything in it is invented.

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { createHubControl } from "../server/hubControl.ts";
import { HubStore } from "../server/hubStore.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";
import { ResearchGrants, researchOwner } from "../server/researchAccess.ts";
import { researchEntry, type ResearchReadSource } from "../server/researchEntry.ts";
import { CURRENT } from "../shared/phoneResearch.ts";
import { createReader } from "../web/src/phoneResearch/reader.ts";

const user = "owner@example.org", host = "hub.example.ts.net";
const config = loadPhoneProjectionConfig(hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: host } }, user));
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "atlas-reader-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const registry = new Registry(path.join(dir, "registry.db"), { cacheFile: ":memory:" });
  cleanup.push(() => registry.close());
  const hub = new HubStore(":memory:");
  cleanup.push(() => hub.close());
  const grants = new ResearchGrants(path.join(dir, "research-grants.db"));
  cleanup.push(() => grants.close());
  const phone = registry.phoneCredentials.issue({ label: "invented phone" });
  const ids = [randomUUID(), randomUUID()].sort() as [string, string];
  const copies = new Map(ids.map((id, i) => [id, { epoch: "first", version: "v1", title: i ? "Ovens" : "Tides" }]));
  const source: ResearchReadSource = {
    projectEpoch: (project) => copies.get(project)?.epoch ?? null,
    overview(project) {
      const c = copies.get(project);
      return c ? { epoch: c.epoch, version: c.version, json: JSON.stringify({
        format: 1, project, title: c.title, copy: { copiedAt: 1, omitted: 0, current: true, records: [], notes: [{ id: "note-1", title: "A note" }] }, sync: { laptopSeenAt: null, stale: null },
      }) } : null;
    },
    item(project, version, id) {
      const c = copies.get(project);
      if (!c || id === "gone") return null;
      return c.version === version ? { epoch: c.epoch, version, json: JSON.stringify({ format: 1, id, text: `${id} of ${c.title}` }) } : "changed";
    },
  };
  const owner = researchOwner({ grants, registry: registry.getDatabase(), projectEpoch: source.projectEpoch });
  const allow = (project: string) => owner.grant(phone.credential.id, project, "read");
  ids.forEach(allow);
  const page = { html: "<!doctype html>", files: new Map() };
  const server = createHubControl(config, registry.phoneCredentials, hub, researchEntry({ config, registry: registry.getDatabase(), grants, source, page }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as { port: number };

  const way = { offline: false, dropsVersion: false };
  const statuses: number[] = [];
  const reader = createReader((input, init = {}) => new Promise((resolve, reject) => {
    if (way.offline) return reject(new TypeError("offline"));
    const pinned = way.dropsVersion ? null : new Headers(init.headers).get("if-match");
    http.get({
      host: "127.0.0.1", port, path: String(input),
      headers: { host: `${host}:8443`, "tailscale-user-login": user, cookie: `am_phone_token=${phone.token}`, "sec-fetch-site": "same-origin", ...(pinned && { "if-match": pinned }) },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (part) => { text += part; });
      res.on("end", () => {
        statuses.push(res.statusCode!);
        resolve(new Response(text, { status: res.statusCode!, headers: res.headers as Record<string, string> }));
      });
    }).on("error", reject);
  }));
  /** The project is taken off and added again, and the user gives access again. The phone does not hear of it. */
  const again = (id: string, more: Partial<{ version: string; title: string }> = {}) => {
    owner.revoke(phone.credential.id, id);
    Object.assign(copies.get(id)!, { epoch: randomUUID(), ...more });
    allow(id);
  };
  await reader.start();
  await reader.open(CURRENT);
  expect(reader.get().items[CURRENT]).toEqual({ state: "ready", text: "current of Tides" });
  expect(reader.get().names).toEqual({ [ids[0]]: "Tides", [ids[1]]: "Ovens" });
  return { reader, ids, copies, again, way, statuses };
}

it.each([["a newer copy", { version: "v2", title: "Harbours" }], ["the same copy", {}]])("drops the old texts when the phone is back, with %s", async (_what, more) => {
  const { reader, ids, again, way } = await setup();
  way.offline = true;
  await reader.check();
  expect(reader.get()).toMatchObject({ away: true, items: { [CURRENT]: { state: "ready" } } });
  again(ids[0], more);
  way.offline = false;
  await reader.check();
  expect(reader.get()).toMatchObject({ phase: "ready", newer: false, away: false, items: {}, view: { overview: { title: "title" in more ? more.title : "Tides" } } });
});

it.each([["428", 428], ["412", 412], ["200", 200]])("drops them when a %s for a text has the new grant", async (_name, status) => {
  const { reader, ids, again, way, statuses } = await setup();
  again(ids[0], { title: "Harbours", ...(status === 412 ? { version: "v2" } : {}) });
  way.dropsVersion = status === 428;
  await reader.open("note-1");
  expect(statuses.at(-1)).toBe(status);
  expect(reader.get()).toMatchObject({ view: null, blank: "regranted", items: {}, names: {} });
  way.dropsVersion = false;
  await reader.refresh();
  await reader.open(CURRENT);
  expect(reader.get()).toMatchObject({ items: { [CURRENT]: { state: "ready", text: "current of Harbours" } }, names: { [ids[0]]: "Harbours", [ids[1]]: "Ovens" } });
});

it("keeps them under the same grant after a 428, and offers a newer copy", async () => {
  const { reader, ids, copies, way, statuses } = await setup();
  way.dropsVersion = true;
  await reader.open("note-1");
  expect(statuses.at(-1)).toBe(428);
  expect(reader.get().items).toEqual({ [CURRENT]: { state: "ready", text: "current of Tides" }, "note-1": { state: "failed" } });
  copies.get(ids[0])!.version = "v2";
  await reader.check();
  expect(reader.get()).toMatchObject({ newer: true, view: { version: '"v1"' }, items: { [CURRENT]: { state: "ready" } } });
});

it("drops the old title of another project when the phone is back", async () => {
  const { reader, ids, again } = await setup();
  again(ids[1], { title: "Kilns" });
  await reader.check();
  expect(reader.get()).toMatchObject({ names: { [ids[0]]: "Tides", [ids[1]]: "Kilns" }, items: { [CURRENT]: { state: "ready" } } });
});
