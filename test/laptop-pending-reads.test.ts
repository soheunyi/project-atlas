// Hold a request body open so the test decides precisely when each write can finish.
import fs from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it } from "vitest";
import { createLaptopFallbackHandler, type LaptopFallbackProjectEntry } from "../server/laptopFallback.ts";
import { mapPath } from "../server/researchMap.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "map-reads-")));
  dirs.push(home);
  const project = (projectId: string): LaptopFallbackProjectEntry => {
    const root = path.join(home, projectId);
    fs.mkdirSync(root);
    const { dev, ino } = fs.lstatSync(root, { bigint: true });
    return { projectId, root, rootIdentity: { dev: String(dev), ino: String(ino) }, notePath: mapPath(root, home), historyPath: null };
  };
  const a = project("a"), other = project("other");
  const index = new Map([["a", a], ["alias", { ...a, projectId: "alias" }], ["other", other]]);
  const host = "127.0.0.1:4321", token = "t".repeat(64);
  let sealed = true;
  const request = (id: string, put = false) => {
    // Separate request handlers must still coordinate access to the same map.
    const handler = createLaptopFallbackHandler({
      home, token, platform: "darwin", allowedHosts: new Set([host]),
      projectIndex: { list: () => [...index.values()], get: key => index.get(key) ?? null },
      syntheticSealForTests() {
        if (!sealed) throw new Error("no longer sealed");
        return { kind: "sealed", holdId: "test", backupSha256: "b", stateDigest: "c", seedSha256: "d", challenge: "e", sourceMarker: "f" };
      },
    });
    const req = Object.assign(new PassThrough(), {
      method: put ? "PUT" : "GET", url: "/api/fallback/atlas/" + id + (put ? "/map" : ""),
      headers: { host, authorization: "Bearer " + token, "content-type": "application/json" },
      socket: { remoteAddress: "127.0.0.1" },
    });
    const result = { status: 0 };
    const res = { writeHead(status: number) { result.status = status; return this; }, end() {} };
    const done = handler(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse).then(() => result.status);
    return { req, result, done };
  };
  return { request, release: () => { sealed = false; }, rebind: () => index.set("alias", { ...other, projectId: "alias" }) };
}

it("waits for all earlier writers of either ID, but keeps unrelated maps readable", async () => {
  const { request } = fixture();
  const first = request("a", true);
  const second = request("a", true);
  const alias = request("alias");
  expect(await request("other").done).toBe(200);
  expect(alias.result.status).toBe(0);
  second.req.end("invalid");
  expect(await second.done).toBe(400);
  expect(alias.result.status).toBe(0);
  first.req.destroy();
  expect(await first.done).toBe(400);
  expect(await alias.done).toBe(200);
  expect(await request("a").done).toBe(200);
});

it.each(["seal", "folder"])("rechecks the %s after waiting for the earlier write", async change => {
  const { request, release, rebind } = fixture();
  const put = request("a", true);
  const read = request("alias");
  if (change === "seal") release();
  else rebind();
  put.req.end("invalid");
  expect(await put.done).toBe(400);
  expect(await read.done).toBe(change === "seal" ? 503 : 409);
});
